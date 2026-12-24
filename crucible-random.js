// ═══════════════════════════════════════════════════════════════════════
//  crucible-random.js
//  Random fights for The Crucible: a battlefield that looks like its terrain
//  and a group of monsters that belongs there and fits a CR budget.
//
//  Pure and deterministic for a given `rng` (a () => [0,1) function). No DOM.
//    CrucibleRandom.THEMES                  — [{ id, label }]
//    CrucibleRandom.battlefield(theme, rng) → { width, height, terrain,
//                                              elevation, ceiling }
//    CrucibleRandom.encounter({ bestiary, theme, target, tolerance, capCr,
//       maxCount, minionsPerStd, usable, rng }) → { picks, totalCr } | null
//  Needs crucible-spatial.js.
// ═══════════════════════════════════════════════════════════════════════
(function (global) {
  'use strict';

  // relief: height of the hills in 5-ft steps; the shares are fractions of
  // the map; special: what makes the place itself.
  const THEMES = {
    forest:    { label: 'Forest',      relief: 2, trees: 0.09, rough: 0.12, rocks: 0.01 },
    grassland: { label: 'Grassland',   relief: 1, trees: 0.01, rough: 0.05, rocks: 0.02 },
    hill:      { label: 'Hills',       relief: 5, trees: 0.02, rough: 0.05, rocks: 0.03 },
    mountain:  { label: 'Mountain',    relief: 9, trees: 0.005, rough: 0.08, rocks: 0.05, step: 2, ravine: 0.4 },
    desert:    { label: 'Desert',      relief: 3, trees: 0, rough: 0.15, rocks: 0.015 },
    swamp:     { label: 'Swamp',       relief: 1, trees: 0.05, rough: 0.06, rocks: 0, pools: 0.32 },
    coastal:   { label: 'Coast',       relief: 3, trees: 0.01, rough: 0.03, rocks: 0.03, shore: true },
    arctic:    { label: 'Arctic',      relief: 3, trees: 0.01, rough: 0.2, rocks: 0.02, ravine: 0.25 },
    underdark: { label: 'Cavern',      relief: 2, trees: 0.03, rough: 0.08, rocks: 0.03, cave: true },
    urban:     { label: 'Town',        relief: 0, trees: 0, rough: 0.01, rocks: 0.035, town: true },
    planar:    { label: 'Strange ruins', relief: 2, trees: 0.02, rough: 0.05, rocks: 0.02, ruins: true, hazard: 0.03 },
  };
  const LIST = Object.entries(THEMES).map(([id, t]) => ({ id, label: t.label }));

  const int = (rng, a, b) => a + Math.floor(rng() * (b - a + 1));
  const pick = (rng, list) => list[Math.floor(rng() * list.length)];
  const grid = (w, h, v) => Array.from({ length: h }, () => new Array(w).fill(v));

  // Smooth noise in 0..1: random values on a coarse lattice, blended.
  function noise(w, h, cell, rng) {
    const gw = Math.ceil(w / cell) + 2, gh = Math.ceil(h / cell) + 2;
    const p = Array.from({ length: gh }, () => Array.from({ length: gw }, () => rng()));
    const ease = t => t * t * (3 - 2 * t), mix = (a, b, t) => a + (b - a) * t;
    return (x, y) => {
      const gx = x / cell, gy = y / cell, i = Math.floor(gx), j = Math.floor(gy), u = ease(gx - i), v = ease(gy - j);
      return mix(mix(p[j][i], p[j][i + 1], u), mix(p[j + 1][i], p[j + 1][i + 1], u), v);
    };
  }

  function battlefield(theme, rng) {
    const t = THEMES[theme] || THEMES.grassland;
    const w = int(rng, 18, 28), h = int(rng, 18, 24);
    const terrain = grid(w, h, null), elevation = grid(w, h, 0);
    let ceiling = 0;
    const inside = (x, y) => x >= 0 && y >= 0 && x < w && y < h;
    const each = f => { for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) f(x, y); };
    const put = (x, y, cell) => { if (inside(x, y) && !terrain[y][x]) terrain[y][x] = cell; };
    // Lumps rather than specks: a few cells around each centre.
    const patches = (share, make, spread) => {
      for (let left = Math.round(w * h * share), guard = 400; left > 0 && guard > 0; guard--) {
        const cx = int(rng, 0, w - 1), cy = int(rng, 0, h - 1), r = spread ? int(rng, 1, 2) : 0;
        for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) {
          if (left > 0 && inside(x, y) && !terrain[y][x] && (r === 0 || rng() < 0.7)) { terrain[y][x] = make(); left--; }
        }
      }
    };

    // Lie of the land.
    if (t.relief) {
      const broad = noise(w, h, 8, rng), fine = noise(w, h, 4, rng), s = t.step || 1;
      let lo = 9;
      each((x, y) => { elevation[y][x] = Math.round((broad(x, y) * 0.8 + fine(x, y) * 0.2) * t.relief * 1.5 / s) * s; lo = Math.min(lo, elevation[y][x]); });
      each((x, y) => { elevation[y][x] -= lo; });
    }
    if (t.ravine && rng() < t.ravine) {
      const across = rng() < 0.5, len = across ? w : h, mid = (across ? h : w) * (0.35 + rng() * 0.3), bridge = int(rng, 4, len - 5);
      const bend = 1.5 + rng() * 2, phase = rng() * 6;
      each((x, y) => {
        const a = across ? x : y, b = across ? y : x;
        if (Math.abs(b - mid - Math.sin(a / 4 + phase) * bend) <= 1.4 && Math.abs(a - bridge) > 0.6) elevation[y][x] = Math.min(elevation[y][x], 0) - 4;
      });
    }
    if (t.pools) {
      const wet = noise(w, h, 5, rng);
      each((x, y) => { if (wet(x, y) < t.pools + 0.08) { elevation[y][x] = -1; put(x, y, { type: 'difficult' }); } });
    }
    if (t.shore) {
      const side = int(rng, 0, 3), line = noise(w, h, 5, rng);
      each((x, y) => {
        const d = [x, y, w - 1 - x, h - 1 - y][side];
        if (d < 4 + line(x, y) * 4) { elevation[y][x] = -1; put(x, y, { type: 'difficult' }); }
        else if (d < 6 + line(x, y) * 4) elevation[y][x] = 0;
      });
    }
    if (t.cave) {
      // Cellular automaton: random rock, smoothed into chambers.
      let rock = Array.from({ length: h }, () => Array.from({ length: w }, () => rng() < 0.4));
      for (let pass = 0; pass < 4; pass++) {
        rock = rock.map((row, y) => row.map((_, x) => {
          let n = 0;
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if (!inside(x + dx, y + dy) || rock[y + dy][x + dx]) n++;
          return n >= 5;
        }));
      }
      each((x, y) => { if (rock[y][x]) terrain[y][x] = { type: 'wall' }; });
      ceiling = int(rng, 5, 10) + Math.max(...elevation.map(r => Math.max(...r)));
    }
    if (t.town) {
      // Buildings: solid, or flat-roofed and climbable.
      for (let n = int(rng, 4, 7), guard = 60; n > 0 && guard > 0; guard--) {
        const bw = int(rng, 3, 6), bh = int(rng, 3, 6), bx = int(rng, 1, w - bw - 1), by = int(rng, 1, h - bh - 1);
        let clear = true;
        for (let y = by - 2; y < by + bh + 2; y++) for (let x = bx - 2; x < bx + bw + 2; x++) if (inside(x, y) && (terrain[y][x] || elevation[y][x])) clear = false;
        if (!clear) continue;
        const roof = rng() < 0.6 ? int(rng, 2, 4) : 0;
        for (let y = by; y < by + bh; y++) for (let x = bx; x < bx + bw; x++) {
          if (roof) elevation[y][x] = roof; else terrain[y][x] = { type: 'wall' };
        }
        n--;
      }
    }
    if (t.ruins) {
      for (let n = int(rng, 4, 7); n > 0; n--) {
        const flat = rng() < 0.5, len = int(rng, 3, 7), x0 = int(rng, 1, w - 2), y0 = int(rng, 1, h - 2);
        for (let i = 0; i < len; i++) if (rng() < 0.85) put(flat ? x0 + i : x0, flat ? y0 : y0 + i, { type: 'wall' });
      }
      const px = int(rng, 4, w - 9), py = int(rng, 4, h - 9), up = int(rng, 2, 4);
      for (let y = py; y < py + 5; y++) for (let x = px; x < px + 5; x++) if (!terrain[y][x]) elevation[y][x] = up;
    }

    // Dressing. Rocks and trees are cover, undergrowth and scree slow you.
    patches(t.trees || 0, () => ({ type: 'cover-34' }), false);
    patches(t.rocks || 0, () => ({ type: 'cover-half' }), false);
    patches(t.rough || 0, () => ({ type: 'difficult' }), true);
    if (t.hazard) {
      const dmgType = pick(rng, ['fire', 'cold', 'necrotic', 'radiant', 'lightning']);
      patches(t.hazard, () => ({ type: 'damaging', dice: '1d6', mod: 0, dmgType }), true);
    }

    // Walls may cut the map up: keep the biggest part and fill in the rest, or
    // knock holes if that leaves too little room.
    const seen = grid(w, h, 0);
    let best = [], id = 0;
    each((x, y) => {
      if (seen[y][x] || (terrain[y][x] && terrain[y][x].type === 'wall')) return;
      const part = [[x, y]]; seen[y][x] = ++id;
      for (let i = 0; i < part.length; i++) {
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = part[i][0] + dx, ny = part[i][1] + dy;
          if (inside(nx, ny) && !seen[ny][nx] && !(terrain[ny][nx] && terrain[ny][nx].type === 'wall')) { seen[ny][nx] = id; part.push([nx, ny]); }
        }
      }
      if (part.length > best.length) best = part;
    });
    if (best.length < w * h * 0.45) return battlefield(theme, rng);
    const keep = new Set(best.map(p => p.join()));
    each((x, y) => { if (!keep.has(x + ',' + y)) terrain[y][x] = { type: 'wall' }; });
    return { width: w, height: h, terrain, elevation, ceiling };
  }

  // Can it take part in a fight on land at all?
  function fightsOnLand(m) {
    const s = (m && m.speed && typeof m.speed === 'object') ? m.speed : null;
    return !s || (s.fly || 0) >= 10 || (s.climb || 0) >= 10 || (s.walk == null ? 30 : s.walk) >= 10;
  }

  // One to three kinds of monster that share a home and a type, with counts
  // that bring the CR total close to `target`. A monster's CR counts in full,
  // a minion's divided by minionsPerStd(cr).
  function encounter(o) {
    const rng = o.rng, tol = o.tolerance || 0.1;
    const weight = m => (Number(m.cr) || 0) / (m.isMinion ? o.minionsPerStd(m.cr) : 1);
    const fits = m => !m.isSolo && Number(m.cr) > 0 && Number(m.cr) <= o.capCr && weight(m) <= o.target * (1 + tol)
      && fightsOnLand(m) && (!o.usable || o.usable(m));
    let pool = (o.bestiary || []).filter(fits);
    const home = pool.filter(m => Array.isArray(m.terrain) && m.terrain.includes(o.theme));
    if (home.length >= 8) pool = home;
    if (!pool.length) return null;
    const kind = m => String(m.type || '').split(/[\s(,]/)[0].toLowerCase();
    const least = Math.max(1, Math.round((o.maxCount || 10) / 8));
    let best = null;
    for (let tries = 0; tries < 400; tries++) {
      const first = pick(rng, pool);
      const kin = pool.filter(m => m !== first && kind(m) === kind(first));
      const cast = [first];
      for (let extra = int(rng, 0, 2); extra > 0 && kin.length; extra--) {
        const m = pick(rng, kin);
        if (!cast.includes(m)) cast.push(m);
      }
      const counts = cast.map(m => (m.isMinion ? Math.max(1, Math.round(o.minionsPerStd(m.cr) / 2)) : 1));
      const total = () => cast.reduce((n, m, i) => n + weight(m) * counts[i], 0);
      const bodies = () => counts.reduce((a, b) => a + b, 0);
      for (let guard = 40; guard > 0; guard--) {
        const room = cast.map((m, i) => i).filter(i => total() + weight(cast[i]) <= o.target * (1 + tol) && bodies() < o.maxCount);
        if (!room.length) break;
        counts[pick(rng, room)]++;
      }
      const off = Math.abs(total() - o.target) / o.target;
      if (bodies() > o.maxCount) continue;
      // Close to the budget first; then prefer more than a single body.
      const score = off + (bodies() < Math.max(2, least) ? 0.15 : 0);
      if (!best || score < best.score) best = { score, totalCr: total(), off, picks: cast.map((m, i) => ({ monster: m, count: counts[i] })) };
      if (best.score <= tol / 2 && tries > 12) break;
    }
    return best && best.off <= Math.max(tol, 0.2) ? { picks: best.picks, totalCr: +best.totalCr.toFixed(2) } : null;
  }

  const CrucibleRandom = { THEMES: LIST, battlefield, encounter, fightsOnLand };
  if (typeof module !== 'undefined' && module.exports) module.exports = CrucibleRandom;
  else global.CrucibleRandom = CrucibleRandom;
})(typeof window !== 'undefined' ? window : globalThis);
