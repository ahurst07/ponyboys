/* Hurst Picks racing engine.
   Reads a Brisnet "PP Data File (single)" comma-delimited card, rates every horse,
   turns ratings into win/place/show probabilities, and builds exacta/trifecta/superfecta tickets.
   Field numbers follow Brisnet's published single-file layout (1-based).
   Works in the browser (window.HPEngine) and in Node (module.exports). */
(function (root) {
  'use strict';

  // ---------- Brisnet field map (1-based field numbers) ----------
  const F = {
    track: 1, date: 2, race: 3, post: 4, dist: 6, surf: 7, raceType: 9, purse: 12,
    claim: 13, conditions: 16, allWeather: 25, trainer: 28, jockey: 33,
    program: 43, ml: 44, name: 45, runStyle: 210, quirin: 211, prime: 251,
    // past performances: 10 slots each, most recent first
    ppDate: 256, ppDays: 266, ppTrack: 276, ppCond: 306, ppDist: 316, ppSurf: 326,
    ppEntrants: 346, ppPost: 356, ppOdds: 516, ppClass: 536,
    ppCall1: 576, ppFinish: 616, ppPace2f: 766, ppPace4f: 776, ppLate: 816, ppFig: 846
  };
  const YDS_PER_F = 220;

  // ---------- CSV ----------
  function parseCSV(text) {
    const rows = []; let row = [], cur = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; }
        else cur += c;
      } else if (c === '"') q = true;
      else if (c === ',') { row.push(cur); cur = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(cur); cur = '';
        if (row.length > 1 || row[0] !== '') rows.push(row);
        row = [];
      } else cur += c;
    }
    if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
    return rows;
  }

  const num = v => { const n = parseFloat(String(v ?? '').trim()); return isNaN(n) ? null : n; };
  const str = v => String(v ?? '').trim();
  const ymd = v => { const m = str(v).match(/^(\d{4})(\d{2})(\d{2})$/); return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null; };
  const surfCode = s => { s = str(s); if (s === 'T' || s === 't') return 'T'; if (s === 'D' || s === 'd') return 'D'; return s ? s.toUpperCase() : 'D'; };
  const furlongs = y => { const n = num(y); return n == null || n === 0 ? null : Math.abs(n) / YDS_PER_F; };
  const parseOdds = s => {
    s = str(s); if (!s) return null;
    const m = s.match(/^(\d+(?:\.\d+)?)\s*[-\/:]\s*(\d+(?:\.\d+)?)$/);
    if (m) return +m[1] / +m[2];
    const n = parseFloat(s); return isNaN(n) ? null : n;
  };

  // ---------- Brisnet file -> card ----------
  function parseBrisnet(text) {
    const rows = parseCSV(text).filter(r => r.length > 260);
    if (!rows.length) throw new Error('This does not look like a Brisnet single-format PP file (expected about 1,400 fields per row).');
    const g = (r, n) => r[n - 1];
    const races = new Map();
    for (const r of rows) {
      const rn = num(g(r, F.race));
      if (!races.has(rn)) {
        const aw = str(g(r, F.allWeather)).toUpperCase() === 'A';
        races.set(rn, {
          num: rn, track: str(g(r, F.track)), date: str(g(r, F.date)),
          dist: furlongs(g(r, F.dist)), about: num(g(r, F.dist)) < 0,
          surf: aw ? 'A' : surfCode(g(r, F.surf)), type: str(g(r, F.raceType)),
          purse: num(g(r, F.purse)), claim: num(g(r, F.claim)), horses: []
        });
      }
      const lines = [];
      for (let k = 0; k < 10; k++) {
        const fig = num(g(r, F.ppFig + k)), d = furlongs(g(r, F.ppDist + k));
        if (!d && !fig) continue;
        lines.push({
          date: ymd(g(r, F.ppDate + k)), track: str(g(r, F.ppTrack + k)), cond: str(g(r, F.ppCond + k)),
          dist: d, surf: surfCode(g(r, F.ppSurf + k)), entrants: num(g(r, F.ppEntrants + k)),
          odds: num(g(r, F.ppOdds + k)), call1: num(g(r, F.ppCall1 + k)), fin: num(g(r, F.ppFinish + k)),
          early: num(g(r, (d && d < 8 ? F.ppPace2f : F.ppPace4f) + k)), late: num(g(r, F.ppLate + k)),
          fig: fig && fig > 0 ? fig : null
        });
      }
      races.get(rn).horses.push({
        program: str(g(r, F.program)) || str(g(r, F.post)), post: num(g(r, F.post)),
        name: str(g(r, F.name)), mlText: str(g(r, F.ml)), ml: parseOdds(g(r, F.ml)),
        trainer: str(g(r, F.trainer)), jockey: str(g(r, F.jockey)),
        runStyle: str(g(r, F.runStyle)).toUpperCase(), quirin: num(g(r, F.quirin)),
        prime: num(g(r, F.prime)), lines
      });
    }
    const list = [...races.values()].sort((a, b) => a.num - b.num);
    return { track: list[0].track, date: list[0].date, races: list };
  }

  // ---------- Rating model ----------
  // Every weight lives here so the backtest can tune them.
  const W = {
    recency: [0.35, 0.25, 0.18, 0.12, 0.10],
    offSurface: 0.5, staleDays: 365, stale: 0.7,
    distAdjPerF: 0.5, distAdjCap: 4,        // stretch-out/cut-back adjustment per furlong per 5 pts of (late - early)
    blendAvg: 0.6, trendMult: 0.5, trendCap: 3,
    bounceJump: 8, bounce: -2,
    layoff90: -1.5, layoff180: -3,
    tripMult: 0.25, tripCap: 3, firstTrip: -1,
    loneSpeed: 3, hotPaceE: -2, hotPaceCloser: 1.5, noSpeedEP: 1.5,
    debutBelowMin: 3, temp: 7,
    marketWeight: 0.35,                     // blend with morning-line odds (Benter-style): p ∝ model^(1-w) · market^w
    valueEdge: 1.25                         // win bet when p × (odds + 1) ≥ this
  };
  const TAKEOUT = { win: 0.17, exacta: 0.21, trifecta: 0.25, superfecta: 0.25 };

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const mean = a => a.reduce((x, y) => x + y, 0) / a.length;

  function rateHorse(h, race, today) {
    const D = race.dist, SU = race.surf;
    const r = { h, parts: [], flags: [] };
    const ls = h.lines.filter(l => l.fig != null);
    // running style: Brisnet's designation first, else first-call positions
    let style = h.runStyle && h.runStyle !== 'NA' ? h.runStyle : '';
    if (!style) {
      const c = ls.slice(0, 5).map(l => l.call1).filter(x => x > 0);
      if (c.length) { const a = mean(c); style = a <= 1.5 ? 'E' : a <= 3 ? 'E/P' : a <= 5 ? 'P' : 'S'; }
    }
    r.style = style || '?';
    const ep = ls.slice(0, 3).map(l => l.early).filter(x => x > 0);
    r.early = ep.length ? mean(ep) : null;
    if (!ls.length) { r.debut = true; r.flags.push(['No figures', 'warn']); return r; }

    const rel = l => {
      let x = l.surf === SU ? 1 : W.offSurface;
      const dd = Math.abs((l.dist ?? D) - D);
      x *= dd <= 0.5 ? 1 : dd <= 1 ? 0.9 : dd <= 2 ? 0.75 : 0.6;
      if (l.date && today && (today - l.date) / 864e5 > W.staleDays) x *= W.stale;
      return x;
    };
    // apples to apples: shift each figure toward today's distance using the horse's early/late pace shape
    const adj = l => {
      if (!l.dist || l.early == null || l.late == null) return 0;
      return clamp(W.distAdjPerF * (D - l.dist) * (l.late - l.early) / 5, -W.distAdjCap, W.distAdjCap);
    };
    const used = ls.slice(0, 5).map((l, k) => ({ l, w: W.recency[k] * rel(l), rel: rel(l), a: l.fig + adj(l) }));
    const wavg = used.reduce((s, u) => s + u.w * u.a, 0) / used.reduce((s, u) => s + u.w, 0);
    const best = Math.max(...used.slice(0, 3).map(u => u.a * u.rel + wavg * (1 - u.rel)));
    const speed = W.blendAvg * wavg + (1 - W.blendAvg) * best;
    const distShift = mean(used.map(u => u.a - u.l.fig));
    r.parts.push(['Speed (distance-adjusted avg ' + wavg.toFixed(1) + ', best ' + best.toFixed(1) + ')', speed]);
    if (Math.abs(distShift) >= 0.5) r.flags.push([(distShift > 0 ? 'Suits trip +' : 'Trip concern ') + distShift.toFixed(1), distShift > 0 ? '' : 'warn']);

    const ch = ls.slice(0, 4).map(l => l.fig).reverse();
    r.trend = 0;
    if (ch.length >= 3) {
      const n = ch.length, mx = (n - 1) / 2, my = mean(ch);
      let nu = 0, de = 0; ch.forEach((y, x) => { nu += (x - mx) * (y - my); de += (x - mx) ** 2; });
      r.trend = nu / de;
      r.parts.push(['Trend ' + (r.trend >= 0 ? '+' : '') + r.trend.toFixed(1) + '/start', clamp(r.trend * W.trendMult, -W.trendCap, W.trendCap)]);
    }
    if (ls.length >= 2) {
      const pa = mean(ls.slice(1, 4).map(l => l.fig));
      if (ls[0].fig - pa >= W.bounceJump) { r.flags.push(['Bounce risk', 'warn']); r.parts.push(['Bounce risk', W.bounce]); }
    }
    const at = ls.filter(l => l.dist && Math.abs(l.dist - D) <= 0.5 && l.surf === SU);
    if (at.length) r.parts.push(['Best at today\'s trip ' + Math.max(...at.map(l => l.fig)), clamp((Math.max(...at.map(l => l.fig)) - speed) * W.tripMult, -W.tripCap, W.tripCap)]);
    else { r.flags.push(['First try at trip', 'warn']); r.parts.push(['No race at this distance/surface', W.firstTrip]); }
    const last = ls[0];
    if (last.dist && last.dist - D >= 1) r.flags.push(['Cutting back', '']);
    else if (last.dist && D - last.dist >= 1) r.flags.push(['Stretching out', '']);
    if (last.surf !== SU) r.flags.push(['Surface switch', '']);
    const lastAny = h.lines.find(l => l.date);
    if (lastAny && today) {
      const days = Math.round((today - lastAny.date) / 864e5);
      if (days >= 60) r.flags.push(['Off ' + days + ' days', days >= 90 ? 'warn' : '']);
      if (days >= 180) r.parts.push(['Long layoff', W.layoff180]); else if (days >= 90) r.parts.push(['Layoff', W.layoff90]);
    }
    return r;
  }

  function rateRace(race, scratched) {
    scratched = scratched || new Set();
    const today = race.date ? ymd(race.date) : new Date();
    const rs = race.horses.filter(h => !scratched.has(h.program)).map(h => rateHorse(h, race, today));
    const live = rs.filter(r => !r.debut);
    // pace scenario
    const isE = r => r.style === 'E' || (r.h.quirin != null && r.h.quirin >= 7);
    const E = live.filter(isE);
    let pace = '';
    for (const r of live) {
      let p = 0;
      if (E.length === 1 && isE(r)) p = W.loneSpeed;
      else if (E.length >= 3) { if (isE(r)) p = W.hotPaceE; else if (r.style === 'P' || r.style === 'S') p = W.hotPaceCloser; }
      else if (E.length === 0 && r.style === 'E/P') p = W.noSpeedEP;
      if (p) r.parts.push(['Pace setup', p]);
    }
    if (E.length === 1) pace = 'Lone speed: #' + E[0].h.program + ' ' + E[0].h.name + ' should control the pace.';
    else if (E.length >= 3) pace = 'Hot pace: ' + E.length + ' early-speed horses. Edge to pressers and closers.';
    else if (E.length === 0) pace = 'No true speed. Edge to horses that sit close (E/P).';
    else pace = 'Honest pace: 2 early-speed horses.';
    for (const r of live) r.rating = r.parts.reduce((s, [, v]) => s + v, 0);
    const floor = live.length ? Math.min(...live.map(r => r.rating)) - W.debutBelowMin : 70;
    for (const r of rs) if (r.debut) { r.rating = floor; r.parts.push(['No figures: set below the field', floor]); }
    // probabilities: model softmax, then blended with the morning line
    const ex = rs.map(r => Math.exp(r.rating / W.temp)), tot = ex.reduce((a, b) => a + b, 0);
    rs.forEach((r, i) => { r.pModel = ex[i] / tot; });
    const hasML = rs.every(r => r.h.ml != null);
    if (hasML) {
      const mi = rs.map(r => 1 / (r.h.ml + 1)), ms = mi.reduce((a, b) => a + b, 0);
      rs.forEach((r, i) => { r.pMkt = mi[i] / ms; });
    } else rs.forEach(r => { r.pMkt = r.pModel; });
    const w = hasML ? W.marketWeight : 0;
    const bl = rs.map(r => Math.pow(r.pModel, 1 - w) * Math.pow(r.pMkt, w)), bs = bl.reduce((a, b) => a + b, 0);
    rs.forEach((r, i) => { r.p = bl[i] / bs; r.fair = 1 / r.p - 1; });
    rs.sort((a, b) => b.p - a.p);
    const P = rs.map(r => r.p), place = harvilleTopK(P, 2), show = harvilleTopK(P, 3);
    rs.forEach((r, i) => {
      r.pPlace = place[i]; r.pShow = show[i];
      r.value = i < 4 && r.h.ml != null && r.p * (r.h.ml + 1) >= W.valueEdge;
      if (r.value) r.flags.unshift(['Value', 'val']);
    });
    const top = rs[0] ? rs[0].p : 0;
    const shape = top >= 0.40 ? 'Strong top choice' : top < 0.22 ? 'Wide open: spread or pass' : 'Contentious';
    return { race, runners: rs, pace, shape };
  }

  // ---------- Harville finishing-order probabilities ----------
  function harvilleTopK(P, k) {
    const n = P.length, out = new Array(n).fill(0);
    const rec = (used, prob, depth) => {
      const rem = 1 - used.reduce((s, i) => s + P[i], 0);
      for (let i = 0; i < n; i++) {
        if (used.includes(i)) continue;
        const pr = prob * P[i] / rem;
        out[i] += pr;
        if (depth + 1 < k) rec(used.concat(i), pr, depth + 1);
      }
    };
    rec([], 1, 0);
    return out;
  }
  function orderProb(P, idx) {
    let pr = 1, rem = 1;
    for (const i of idx) { pr *= P[i] / rem; rem -= P[i]; }
    return pr;
  }

  // ---------- Tickets ----------
  const BET = {
    exacta: { legs: 2, base: 1, budget: 8 },
    trifecta: { legs: 3, base: 0.5, budget: 12 },
    superfecta: { legs: 4, base: 0.1, budget: 10 }
  };
  // Picks the part-wheel with the best estimated return. Payout per combo is estimated from the
  // public's (morning-line) chances: payout ≈ base × (1 − takeout) / P_public(order).
  function bestTicket(P, Q, legs, base, budget, take) {
    const n = P.length; if (n < legs) return null;
    const maxDepth = Math.min(n, legs + 3);
    let best = null;
    const sizes = [];
    const gen = (prev, acc) => {
      if (acc.length === legs) { sizes.push(acc.slice()); return; }
      for (let s = Math.max(prev, acc.length + 1); s <= maxDepth; s++) {
        if (acc.length === 0 && s > 2) break;
        gen(s, acc.concat(s));
      }
    };
    gen(1, []);
    for (const sz of sizes) {
      let combos = 0, prob = 0, ret = 0;
      const walk = (leg, used) => {
        if (leg === legs) {
          combos++;
          const p = orderProb(P, used); prob += p;
          ret += p * base * (1 - take) / Math.max(orderProb(Q, used), 1e-6);
          return;
        }
        for (let i = 0; i < sz[leg]; i++) if (!used.includes(i)) walk(leg + 1, used.concat(i));
      };
      walk(0, []);
      const cost = +(combos * base).toFixed(2);
      if (!combos || cost > budget) continue;
      const roi = ret / cost - 1, profit = ret - cost;
      const t = { sizes: sz, combos, cost, prob, roi, profit, breakEven: cost / prob };
      if (!best || profit > best.profit + 1e-9) best = t;
    }
    if (best) best.play = best.roi >= 0.10;
    return best;
  }
  // Best box: always includes the top pick, then tries every group of `legs` to `legs + 2` horses
  // from the top 6 (not just the top N), so a box can include an overlay further down the order.
  function bestBox(P, Q, legs, base, budget, take) {
    const n = Math.min(P.length, 6); if (n < legs) return null;
    let best = null;
    const perms = (set, k, used, out) => {
      if (used.length === k) { out.push(used); return; }
      for (const i of set) if (!used.includes(i)) perms(set, k, used.concat(i), out);
    };
    const pick = (start, acc, size) => {
      if (acc.length === size) {
        const orders = []; perms(acc, legs, [], orders);
        const cost = +(orders.length * base).toFixed(2);
        if (cost > budget) return;
        let prob = 0, ret = 0;
        for (const o of orders) { const p = orderProb(P, o); prob += p; ret += p * base * (1 - take) / Math.max(orderProb(Q, o), 1e-6); }
        const t = { horses: acc.slice(), combos: orders.length, cost, prob, roi: ret / cost - 1, profit: ret - cost, breakEven: cost / prob };
        if (!best || t.profit > best.profit + 1e-9) best = t;
        return;
      }
      for (let i = start; i < n; i++) pick(i + 1, acc.concat(i), size);
    };
    for (let size = legs; size <= Math.min(n, legs + 2); size++) pick(1, [0], size);
    if (best) best.play = best.roi >= 0.10;
    return best;
  }
  function tickets(rated, opts) {
    const o = Object.assign({}, BET, opts || {});
    const P = rated.runners.map(r => r.p), Q = rated.runners.map(r => r.pMkt), prog = rated.runners.map(r => r.h.program);
    const out = {};
    for (const k of ['exacta', 'trifecta', 'superfecta']) {
      const b = o[k], t = bestTicket(P, Q, b.legs, b.base, b.budget, TAKEOUT[k]);
      if (t) t.legs = t.sizes.map(s => prog.slice(0, s));
      out[k] = t;
      const bx = bestBox(P, Q, b.legs, b.base, b.budget, TAKEOUT[k]);
      if (bx) { bx.box = bx.horses.map(i => prog[i]); bx.better = !t || bx.profit > t.profit; }
      out[k + 'Box'] = bx;
    }
    out.win = rated.runners.filter(r => r.value).map(r => r.h.program);
    return out;
  }

  // ---------- Race projection: running order at each quarter mile ----------
  // Early position comes from each horse's early pace figures and running style;
  // the finish comes from the overall rating; calls in between blend the two.
  function projectRace(rated) {
    const rs = rated.runners, n = rs.length, D = rated.race.dist || 6;
    if (n < 2) return null;
    const z = vals => {
      const ok = vals.filter(v => v != null), m = ok.length ? mean(ok) : 0;
      const sd = ok.length > 1 ? Math.sqrt(mean(ok.map(v => (v - m) ** 2))) || 1 : 1;
      return vals.map(v => v == null ? -0.5 : (v - m) / sd);
    };
    const styleB = { 'E': 0.7, 'E/P': 0.3, 'P': -0.25, 'S': -0.75 };
    const ze = z(rs.map(r => r.early)), zf = z(rs.map(r => Math.log(r.p) * W.temp));
    const isE = r => r.style === 'E' || (r.h.quirin != null && r.h.quirin >= 7);
    const loneE = rs.filter(r => !r.debut && isE(r)).length === 1;
    const early = rs.map((r, i) => ze[i] + (styleB[r.style] ?? -0.2) + (r.h.quirin != null ? (r.h.quirin - 4) * 0.08 : 0) + (loneE && !r.debut && isE(r) ? 1.5 : 0));
    const points = [];
    for (let f = 2; f < D - 0.25; f += 2) points.push(f);
    points.push(D);
    const label = f => f === D ? 'Finish' : ({ 2: '¼', 4: '½', 6: '¾', 8: '1 mile', 10: '1¼', 12: '1½' }[f] || f + 'f');
    const calls = points.map(f => {
      const g = Math.pow(f / D, 1.4);
      const sc = rs.map((r, i) => (1 - g) * early[i] + g * zf[i]);
      const order = sc.map((s, i) => [s, i]).sort((a, b) => b[0] - a[0]).map(x => x[1]);
      const pos = new Array(n); order.forEach((i, k) => { pos[i] = k + 1; });
      return { f, label: label(f), pos };
    });
    // narrative
    const lines = [], prog = i => '#' + rs[i].h.program + ' ' + rs[i].h.name;
    const first = calls[0].pos, fin = calls[calls.length - 1].pos;
    const leader = first.indexOf(1), second = first.indexOf(2);
    const leadGap = early[leader] - early[second];
    lines.push(prog(leader) + (leadGap > 0.6 ? ' projects to clear the field early and control the pace' : ' should break sharply and show the way, with ' + prog(second) + ' right alongside') + '.');
    if (fin[leader] >= 4) lines.push('That pace looks hard to hold: ' + prog(leader).split(' ')[0] + ' projects to fade to ' + ord(fin[leader]) + ' by the wire.');
    else if (fin[leader] === 1) lines.push(prog(leader).split(' ')[0] + ' projects to wire the field if left alone up front.');
    else lines.push(prog(leader).split(' ')[0] + ' should hang on for a piece of it, projected ' + ord(fin[leader]) + '.');
    const gains = rs.map((r, i) => [first[i] - fin[i], i]).sort((a, b) => b[0] - a[0]);
    if (gains[0][0] >= 2) { const i = gains[0][1]; lines.push(prog(i) + ' sits ' + ord(first[i]) + ' early and makes the biggest late run, projected ' + ord(fin[i]) + '.'); }
    const winner = fin.indexOf(1);
    if (winner !== leader && !(gains[0][0] >= 2 && gains[0][1] === winner)) lines.push(prog(winner) + ' stalks in ' + ord(first[winner]) + ' early and projects to get there late.');
    const fades = rs.map((r, i) => [fin[i] - first[i], i]).filter(x => x[0] >= 3 && x[1] !== leader).sort((a, b) => b[0] - a[0]);
    if (fades.length) lines.push(prog(fades[0][1]) + ' shows early speed but projects to back up to ' + ord(fin[fades[0][1]]) + '.');
    const top = [1, 2, 3, 4].filter(k => k <= n).map(k => '#' + rs[fin.indexOf(k)].h.program);
    lines.push('Projected finish: ' + top.join('-') + '.');
    return { calls, lines, n };
  }
  function ord(k) { return k + (k % 10 === 1 && k !== 11 ? 'st' : k % 10 === 2 && k !== 12 ? 'nd' : k % 10 === 3 && k !== 13 ? 'rd' : 'th'); }

  // ---------- Best bets of the day ----------
  // Every playable bet on the card, scored by edge (capped so paper longshot edges don't dominate)
  // times the square root of its hit rate, so strong, likely bets rise to the top.
  function bestBets(ratedRaces, limit) {
    const out = [];
    for (const r of ratedRaces) {
      const t = r.t || {};
      for (const x of r.runners.filter(x => x.value)) {
        const roi = x.p * (x.h.ml + 1) - 1;
        out.push({ race: r.race.num, kind: 'Win', horses: [x.h.program], name: x.h.name, prob: x.p, roi, cost: null,
          note: Math.round(x.p * 100) + '% to win vs ' + x.h.mlText + ' morning line' });
      }
      for (const k of ['exacta', 'trifecta', 'superfecta']) {
        const w = t[k], b = t[k + 'Box'], use = b && b.better ? b : w;
        if (!use || !use.play) continue;
        const isBox = use === b;
        out.push({ race: r.race.num, kind: k[0].toUpperCase() + k.slice(1) + (isBox ? ' box' : ''), legs: isBox ? null : use.legs,
          horses: isBox ? use.box : null, prob: use.prob, roi: use.roi, cost: use.cost,
          note: 'hits ' + Math.round(use.prob * 100) + '% · ' + use.combos + ' combos' });
      }
    }
    out.forEach(o => { o.score = Math.min(o.roi, 1.5) * Math.sqrt(o.prob); });
    out.sort((a, b) => b.score - a.score);
    // at most one bet per race in the headline list, so the picks spread across the card
    const seen = new Set(), top = [];
    for (const o of out) { if (seen.has(o.race)) continue; seen.add(o.race); top.push(o); if (top.length >= (limit || 3)) break; }
    return top;
  }

  const api = { F, W, BET, TAKEOUT, projectRace, bestBets, parseCSV, parseBrisnet, rateRace, tickets, harvilleTopK, orderProb, parseOdds };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.HPEngine = api;
})(typeof window !== 'undefined' ? window : globalThis);
