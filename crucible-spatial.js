// ═══════════════════════════════════════════════════════════════════════
//  crucible-spatial.js
//  Pure helpers for the tactical engine: distance, pathfinding, sight and
//  cover, placement, AoE volumes, threat scoring — in three dimensions.
//
//  UNITS: everything is in 5-ft cells, including height. A combatant fills
//  an N×N×N block whose lowest corner is (x, y, z); z is the height of its
//  feet. map.elevation[y][x] is the ground level of a cell (missing = 0).
//  Anything without a z is treated as standing at level 0, so a map with no
//  elevation behaves exactly like the flat grid it used to be.
//
//  No DOM access. No engine state. Same IIFE pattern as pc-features.js.
//  Loaded by crucible-dm.html BEFORE crucible-engine.js.
// ═══════════════════════════════════════════════════════════════════════
(function (global) {
  'use strict';

  const CrucibleSpatial = {};

  const zOf = p => (p && typeof p.z === 'number') ? p.z : 0;

  function chebyshev(a, b) {
    return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(zOf(a) - zOf(b)));
  }

  CrucibleSpatial.chebyshev = chebyshev;

  // ─────────── Creature size / grid footprints (v3.8) ───────────
  // A combatant occupies an N×N block of cells anchored at its (x, y)
  // top-left corner, where N = c.sizeCells (Tiny/Small/Medium→1, Large→2,
  // Huge→3, Gargantuan→4). Absent/invalid sizeCells defaults to 1. It is
  // also N cells tall.
  function sizeOf(c) {
    const n = c && c.sizeCells;
    return (typeof n === 'number' && n >= 1) ? Math.floor(n) : 1;
  }
  CrucibleSpatial.sizeOf = sizeOf;

  // Every cell occupied by c's footprint.
  function footprintCells(c) {
    const n = sizeOf(c);
    const out = [];
    for (let dy = 0; dy < n; dy++) {
      for (let dx = 0; dx < n; dx++) out.push({ x: c.x + dx, y: c.y + dy });
    }
    return out;
  }
  CrucibleSpatial.footprintCells = footprintCells;

  // Gap between two closed integer intervals [lo1,hi1] and [lo2,hi2] on one
  // axis: 0 if they overlap/touch-with-overlap, else the positive separation.
  function axisGap(lo1, hi1, lo2, hi2) {
    if (hi1 < lo2) return lo2 - hi1;
    if (hi2 < lo1) return lo1 - hi2;
    return 0;
  }

  // Chebyshev distance between the two bodies, edge-to-edge, height included:
  //   0 = they overlap, 1 = adjacent (incl. diagonally / one level up), etc.
  // Reduces to chebyshev(a, b) when both are 1×1. This is the canonical
  // COMBATANT-to-COMBATANT distance; cell-to-cell math still uses chebyshev.
  function combatDistance(a, b) {
    const an = sizeOf(a), bn = sizeOf(b);
    const az = zOf(a), bz = zOf(b);
    const dx = axisGap(a.x, a.x + an - 1, b.x, b.x + bn - 1);
    const dy = axisGap(a.y, a.y + an - 1, b.y, b.y + bn - 1);
    const dz = axisGap(az, az + an - 1, bz, bz + bn - 1);
    return Math.max(dx, dy, dz);
  }
  CrucibleSpatial.combatDistance = combatDistance;

  // Terrain accessors. map.terrain is an optional 2D array [y][x] of cells:
  //   null | { type: 'wall'|'difficult'|'damaging', dice?, mod?, dmgType? }
  // Empty/missing cells are open ground. Walls reach the sky; for a wall that
  // can be climbed or flown over, raise the ground instead.
  function terrainAt(map, x, y) {
    if (!map || !map.terrain) return null;
    const row = map.terrain[y];
    return (row && row[x]) || null;
  }
  CrucibleSpatial.terrainAt = terrainAt;

  function isWall(map, x, y) {
    const t = terrainAt(map, x, y);
    if (t && t.type === 'wall') return true;
    // back-compat: legacy blocked array still respected
    if (map && map.blocked && map.blocked[y] && map.blocked[y][x] === true) return true;
    return false;
  }
  CrucibleSpatial.isWall = isWall;

  function stepCost(map, x, y) {
    const t = terrainAt(map, x, y);
    return (t && t.type === 'difficult') ? 2 : 1;
  }
  CrucibleSpatial.stepCost = stepCost;

  // ─────────── Elevation ───────────
  const SKY = 16;           // open sky: fliers go up to 80 ft above the highest ground
  const DIFFICULT_TYPES = { difficult: 1 };

  function groundAt(map, x, y) {
    const e = map && map.elevation;
    const row = e && e[y];
    return (row && Number(row[x])) || 0;
  }
  CrucibleSpatial.groundAt = groundAt;

  // Ground level a creature of n×n cells stands at: the highest cell under it.
  function groundUnder(map, x, y, n) {
    if (!map || !map.elevation) return 0;
    n = n || 1;
    let g = -Infinity;
    for (let dy = 0; dy < n; dy++) {
      for (let dx = 0; dx < n; dx++) g = Math.max(g, groundAt(map, x + dx, y + dy));
    }
    return g;
  }
  CrucibleSpatial.groundUnder = groundUnder;

  // Per-map facts the searches lean on. Cached; call refreshMap(map) after
  // editing a map in place (runTrial does so at the start of every fight).
  const INFO = new WeakMap();
  function buildInfo(map) {
    let lo = Infinity, hi = -Infinity, walls = !!map.blocked;
    for (let y = 0; y < map.height; y++) {
      for (let x = 0; x < map.width; x++) {
        const g = groundAt(map, x, y);
        if (g < lo) lo = g;
        if (g > hi) hi = g;
        if (!walls && isWall(map, x, y)) walls = true;
      }
    }
    if (lo === Infinity) lo = hi = 0;
    // map.ceiling: height in cells above level 0. 0/missing = open sky.
    const roof = Number(map.ceiling) > 0 ? Number(map.ceiling) : Infinity;
    return { flat: lo === hi, lo, hi, walls, top: Math.min(roof, hi + SKY), roof, grids: {} };
  }
  function mapInfo(map) {
    let i = INFO.get(map);
    if (!i) INFO.set(map, i = buildInfo(map));
    return i;
  }
  CrucibleSpatial.mapInfo = mapInfo;
  CrucibleSpatial.refreshMap = map => { if (map) INFO.set(map, buildInfo(map)); };

  // Footprint lookups for one creature size: ground level, entry cost, and
  // whether the anchor is usable at all.
  function gridFor(map, n) {
    const info = mapInfo(map);
    if (info.grids[n]) return info.grids[n];
    const w = map.width, h = map.height;
    const ground = new Int16Array(w * h), cost = new Uint8Array(w * h), open = new Uint8Array(w * h);
    for (let y = 0; y + n <= h; y++) {
      for (let x = 0; x + n <= w; x++) {
        const k = y * w + x;
        let ok = 1, hard = 1;
        for (let dy = 0; dy < n && ok; dy++) {
          for (let dx = 0; dx < n; dx++) {
            if (isWall(map, x + dx, y + dy)) { ok = 0; break; }
            const t = terrainAt(map, x + dx, y + dy);
            if (t && DIFFICULT_TYPES[t.type]) hard = 2;
          }
        }
        open[k] = ok; cost[k] = hard; ground[k] = groundUnder(map, x, y, n);
      }
    }
    return (info.grids[n] = { ground, cost, open });
  }

  // Who stands where, height included. Pass the result as options.occupied.
  // (A plain Set of "x,y" keys still works and blocks every level.)
  function occupancy(combatants, exclude) {
    const cells = new Map();
    for (const d of (combatants || [])) {
      if (d === exclude || d.dead || d.downed) continue;
      if (typeof d.x !== 'number' || typeof d.y !== 'number') continue;
      const n = sizeOf(d), z = zOf(d);
      for (const cell of footprintCells(d)) {
        const k = cell.x + ',' + cell.y;
        if (!cells.has(k)) cells.set(k, []);
        cells.get(k).push(z, z + n);
      }
    }
    return {
      cells,
      hits(x, y, z, tall) {
        const spans = cells.get(x + ',' + y);
        if (!spans) return false;
        for (let i = 0; i < spans.length; i += 2) if (z < spans[i + 1] && z + tall > spans[i]) return true;
        return false;
      },
    };
  }
  CrucibleSpatial.occupancy = occupancy;

  // How a combatant moves. Speeds are cells per turn.
  function moverOf(c) {
    return { sizeCells: sizeOf(c), fly: !!(c && c.flySpeed > 0), climb: !!(c && c.climbSpeed > 0) };
  }
  CrucibleSpatial.moverOf = moverOf;

  // Something to hold on to: a neighbouring cell whose ground reaches at least
  // this high. That is what lets a creature stay part-way up a cliff.
  function canCling(map, x, y, z, n) {
    for (let cy = y - 1; cy <= y + n; cy++) {
      for (let cx = x - 1; cx <= x + n; cx++) {
        if (cx >= x && cx < x + n && cy >= y && cy < y + n) continue;
        if (cx < 0 || cy < 0 || cx >= map.width || cy >= map.height) continue;
        if (!isWall(map, cx, cy) && groundAt(map, cx, cy) >= z) return true;
      }
    }
    return false;
  }
  CrucibleSpatial.canCling = canCling;

  // Up in the air (flying or clinging) rather than standing on the ground.
  function isAirborne(map, c) {
    return !!c && zOf(c) > groundUnder(map, c.x, c.y, sizeOf(c));
  }
  CrucibleSpatial.isAirborne = isAirborne;

  // ─────────── Sight ───────────
  // Cell of a's footprint nearest to b: large creatures look and are seen
  // from the side that faces the other party, not from their top-left corner.
  function facingCell(a, b) {
    const n = sizeOf(a), m = sizeOf(b);
    const clamp = (lo, len, t0, t1) => (t1 < lo ? lo : t0 > lo + len - 1 ? lo + len - 1 : Math.max(lo, t0));
    return { x: clamp(a.x, n, b.x, b.x + m - 1), y: clamp(a.y, n, b.y, b.y + m - 1) };
  }

  // Bresenham walk between two cells; calls visit(x, y, t) for each cell
  // strictly between them, t running 0→1. Stops early if visit returns false.
  function walkLine(p, q, visit) {
    let x0 = p.x, y0 = p.y;
    const x1 = q.x, y1 = q.y;
    const dx = Math.abs(x1 - x0), dy = Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1;
    const steps = Math.max(dx, dy);
    let err = dx - dy, i = 0;
    while (true) {
      const end = x0 === x1 && y0 === y1;
      if (!end && !(x0 === p.x && y0 === p.y) && visit(x0, y0, i / steps) === false) return false;
      if (end) return true;
      const e2 = 2 * err;
      if (e2 > -dy) { err -= dy; x0 += sx; }
      if (e2 <  dx) { err += dx; y0 += sy; }
      i++;
    }
  }

  const inBody = (c, x, y) => x >= c.x && y >= c.y && x < c.x + sizeOf(c) && y < c.y + sizeOf(c);
  // Without a z, a point sits on whatever ground is there.
  const feet = (map, p) => (p && typeof p.z === 'number') ? p.z : groundUnder(map, p.x, p.y, sizeOf(p));

  // How much of the target the ground hides: 0 (nothing) … 3 (everything).
  // Looks from the viewer's eyes at the target's head, middle and feet.
  function groundHides(map, from, to) {
    const info = mapInfo(map);
    if (info.flat) return 0;
    const a = facingCell(from, to), b = facingCell(to, from);
    const eye = feet(map, from) + 0.9 * sizeOf(from);
    const base = feet(map, to), tall = sizeOf(to);
    // Fast exit: the whole sight line clears the highest ground on the map.
    if (Math.min(eye, base + 0.1) >= info.hi) return 0;
    let hidden = 0;
    for (const part of [0.9, 0.5, 0.1]) {
      const aim = base + part * tall;
      const clear = walkLine(a, b, (x, y, t) => {
        if (inBody(from, x, y) || inBody(to, x, y)) return true;
        return groundAt(map, x, y) <= eye + (aim - eye) * t;
      });
      if (!clear) hidden++;
    }
    return hidden;
  }

  // True unless a wall, or the ground itself, blocks every sight line.
  // Endpoints don't block themselves.
  function hasLineOfSight(map, from, to) {
    if (!map || !from || !to) return true;
    const info = mapInfo(map);
    if (info.walls
        && !walkLine(facingCell(from, to), facingCell(to, from), (x, y) => !isWall(map, x, y))) return false;
    return groundHides(map, from, to) < 3;
  }
  CrucibleSpatial.hasLineOfSight = hasLineOfSight;

  // ─────────── 5.5e cover (2024 PHB) ───────────
  // Cover between an attacker (or AoE origin) and a target. Most protective
  // source applies — sources never stack:
  //   'total'          — nothing of the target can be seen → can't be targeted
  //   'three-quarters' — +5 AC / +5 DEX saves
  //   'half'           — +2 / +2
  //   null             — clear shot
  // Sources: walls (total); the ground, by how much of the target a ledge
  // hides; obstacle terrain { type:'cover-half' } (3 ft: low wall, furniture,
  // rubble) and { type:'cover-34' } (10 ft: arrow slit, portcullis, trunk),
  // which only count when the shot passes below their top; and creatures the
  // shot passes through (half).
  const OBSTACLE_TOP = { 'cover-half': 0.6, 'cover-34': 2 };

  function coverBetween(map, attacker, target, occupants) {
    if (!attacker || !target
        || typeof attacker.x !== 'number' || typeof target.x !== 'number') return null;
    if (!hasLineOfSight(map, attacker, target)) return 'total';
    const z0 = map ? feet(map, attacker) : zOf(attacker), z1 = map ? feet(map, target) : zOf(target);
    const from = z0 + sizeOf(attacker) / 2, to = z1 + sizeOf(target) / 2;
    const hidden = map ? groundHides(map, attacker, target) : 0;
    if (hidden === 2) return 'three-quarters';
    let cover = hidden === 1 ? 'half' : null;
    const line = [];
    walkLine(facingCell(attacker, target), facingCell(target, attacker), (x, y, t) => {
      if (!inBody(attacker, x, y) && !inBody(target, x, y)) line.push({ x, y, z: from + (to - from) * t });
    });
    for (const p of line) {
      const t = terrainAt(map, p.x, p.y);
      const top = t && OBSTACLE_TOP[t.type];
      if (!top || p.z >= groundAt(map, p.x, p.y) + top) continue;
      if (t.type === 'cover-34') return 'three-quarters';   // best short of total
      cover = 'half';
    }
    // An intervening creature (either side, not the two involved) grants
    // half cover. Downed/dead bodies don't.
    if (!cover && Array.isArray(occupants)) {
      for (const o of occupants) {
        if (o === attacker || o === target || o.dead || o.downed) continue;
        if (typeof o.x !== 'number' || typeof o.y !== 'number') continue;
        const oz = map ? feet(map, o) : zOf(o);
        if (line.some(p => inBody(o, p.x, p.y) && p.z >= oz && p.z < oz + sizeOf(o))) { cover = 'half'; break; }
      }
    }
    return cover;
  }
  CrucibleSpatial.coverBetween = coverBetween;

  // AC / DEX-save bonus for a cover level.
  function coverAcBonus(cover) {
    return cover === 'three-quarters' ? 5 : cover === 'half' ? 2 : 0;
  }
  CrucibleSpatial.coverAcBonus = coverAcBonus;

  // ─────────── Movement ───────────
  // Costs, in cells of movement:
  //   • a step on the level or one level down: 1 (2 into difficult ground)
  //   • a step one level up (slope, stairs, ledge): +1, unless it can climb
  //   • a sheer face of two levels or more: 2 per level up or down, 1 with a
  //     climb speed. A creature may end its turn part-way, holding on.
  //   • flying: 1 per cell in any direction, difficult ground ignored
  //
  // search() is the one A*/Dijkstra core behind the four finders below.
  // o.h must not overestimate; o.progress (lower = closer) picks the best
  // partial result when the budget runs out.
  const STEPS8 = [[-1,-1],[0,-1],[1,-1],[-1,0],[1,0],[-1,1],[0,1],[1,1]];

  function search(start, map, options, o) {
    const maxSteps = options.maxSteps != null ? options.maxSteps : Infinity;
    const n = (typeof options.sizeCells === 'number' && options.sizeCells >= 1)
      ? Math.floor(options.sizeCells) : 1;
    const fly = !!options.fly, climb = !!options.climb;
    const occ = options.occupied || null;
    const info = mapInfo(map), grid = gridFor(map, n);
    const w = map.width, h = map.height, plane = w * h;
    const lo = info.lo, top = info.top;
    // A room whose ceiling is lower than the creature still lets it walk.
    const headroom = z => z + n <= info.roof || z <= info.lo;

    function free(x, y, z) {
      if (!occ) return true;
      for (let dy = 0; dy < n; dy++) {
        for (let dx = 0; dx < n; dx++) {
          if (occ.hits ? occ.hits(x + dx, y + dy, z, n) : occ.has((x + dx) + ',' + (y + dy))) return false;
        }
      }
      return true;
    }
    const key = (x, y, z) => (z - lo) * plane + y * w + x;

    // Binary heap ordered by (f, insertion): the same order a linear
    // first-lowest scan gives, without the scan.
    const heap = [];
    let seq = 0;
    // Fliers have many equally short routes; `sway` prefers the level one.
    const less = (a, b) => a.f < b.f || (a.f === b.f && (a.sway < b.sway || (a.sway === b.sway && a.seq < b.seq)));
    function push(node) {
      node.seq = seq++;
      let i = heap.push(node) - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (!less(heap[i], heap[p])) break;
        const t = heap[i]; heap[i] = heap[p]; heap[p] = t; i = p;
      }
    }
    function pop() {
      const first = heap[0], last = heap.pop();
      if (heap.length) {
        heap[0] = last;
        for (let i = 0; ;) {
          const l = 2 * i + 1, r = l + 1;
          let s = i;
          if (l < heap.length && less(heap[l], heap[s])) s = l;
          if (r < heap.length && less(heap[r], heap[s])) s = r;
          if (s === i) break;
          const t = heap[i]; heap[i] = heap[s]; heap[s] = t; i = s;
        }
      }
      return first;
    }

    const z0 = typeof start.z === 'number' ? start.z : groundUnder(map, start.x, start.y, n);
    const root = { x: start.x, y: start.y, z: z0, g: 0, cost: 0, sway: 0, f: o.h(start.x, start.y, z0), parent: null };
    const best = new Map([[key(root.x, root.y, z0), 0]]);
    push(root);
    let near = null, nearP = Infinity, capped = false;

    function reach(cur, x, y, z, cost) {
      const g = cur.g + cost;
      if (g > maxSteps) { capped = true; return; }
      const k = key(x, y, z), prev = best.get(k);
      if (prev !== undefined && prev <= g) return;
      if (!free(x, y, z)) return;
      best.set(k, g);
      push({ x, y, z, g, cost, sway: fly ? cur.sway + Math.abs(z - cur.z) : 0, f: g + o.h(x, y, z), parent: cur });
    }

    while (heap.length) {
      const cur = pop();
      if (cur.g > best.get(key(cur.x, cur.y, cur.z))) continue;   // superseded
      if (o.goal && o.goal(cur)) return { found: cur, near, nearP, capped };
      if (o.visit) o.visit(cur);
      if (cur.g > 0 && o.progress) {
        const p = o.progress(cur.x, cur.y, cur.z);
        // Deterministic tiebreak: lower cost, then lower y, then lower x.
        // Stops oscillation when pursuing an unreachable target across turns.
        if (p < nearP || (p === nearP && (cur.g < near.g
            || (cur.g === near.g && (cur.y < near.y || (cur.y === near.y && cur.x < near.x)))))) {
          nearP = p; near = cur;
        }
      }
      for (const [dx, dy] of STEPS8) {
        const x = cur.x + dx, y = cur.y + dy;
        if (x < 0 || y < 0 || x + n > w || y + n > h) continue;
        const k = y * w + x;
        if (!grid.open[k]) continue;
        const g = grid.ground[k];
        if (fly) {
          for (let z = cur.z - 1; z <= cur.z + 1; z++) {
            if (z < g || z + n > top && z > cur.z || !headroom(z)) continue;
            reach(cur, x, y, z, z === g ? grid.cost[k] : 1);
          }
          continue;
        }
        const rise = g - cur.z;
        if (rise > 1 || !headroom(g)) continue;                // sheer face: climb first
        if (rise === 1) reach(cur, x, y, g, grid.cost[k] + (climb ? 0 : 1));
        else if (rise >= -1) reach(cur, x, y, g, grid.cost[k]);
        // Over the edge, or sideways along a face, holding on.
        else if (canCling(map, x, y, cur.z, n)) reach(cur, x, y, cur.z, climb ? 1 : 2);
      }
      const g = grid.ground[cur.y * w + cur.x];
      if (fly) {
        if (cur.z + 1 + n <= top && headroom(cur.z + 1)) reach(cur, cur.x, cur.y, cur.z + 1, 1);
        if (cur.z > g) reach(cur, cur.x, cur.y, cur.z - 1, 1);
      } else if (!info.flat) {
        if (headroom(cur.z + 1) && canCling(map, cur.x, cur.y, cur.z + 1, n)) reach(cur, cur.x, cur.y, cur.z + 1, climb ? 1 : 2);
        if (cur.z > g) reach(cur, cur.x, cur.y, cur.z - 1, climb ? 1 : 2);
      }
    }
    return { found: null, near, nearP, capped };
  }

  // Cells from start (excluded) to node (included). z appears once height
  // matters, cost when a step takes more than one cell of movement.
  function trace(node, map, fly) {
    const path = [], tall = fly || !mapInfo(map).flat;
    for (let n = node; n.parent; n = n.parent) {
      const cell = { x: n.x, y: n.y };
      if (tall) cell.z = n.z;
      if (n.cost !== 1) cell.cost = n.cost;
      path.unshift(cell);
    }
    return path;
  }

  function pathCost(path) {
    let t = 0;
    for (const p of path) t += p.cost || 1;
    return t;
  }
  CrucibleSpatial.pathCost = pathCost;

  function trim(path, budget) {
    let t = 0, i = 0;
    while (i < path.length && t + (path[i].cost || 1) <= budget) t += path[i++].cost || 1;
    return path.slice(0, i);
  }

  // Where the straight-line partial would walk into a dead end (cliffs,
  // walls), plan the whole route and take as much of it as fits.
  const needsRoute = map => { const i = mapInfo(map); return i.walls || !i.flat; };

  // Shortest route from start to goal. options:
  //   maxSteps, sizeCells, fly, climb, occupied
  //   stopWhenAdjacent: combatant — stop beside it instead of on `goal`
  //   reach: with stopWhenAdjacent, settle for this distance if nothing
  //          closer can be reached (a 10-ft reach against a low flier)
  // Out of budget → as far as it gets. Unreachable → [], except that a
  // target in the air is still followed from below.
  function findPath(start, goal, map, options) {
    options = options || {};
    const stopAdj = options.stopWhenAdjacent || null;
    const n = options.sizeCells || 1;
    const goalZ = typeof goal.z === 'number' ? goal.z
      : stopAdj && typeof stopAdj.z === 'number' ? stopAdj.z : groundUnder(map, goal.x, goal.y, 1);
    const from = { x: start.x, y: start.y,
                   z: typeof start.z === 'number' ? start.z : groundUnder(map, start.x, start.y, n) };
    if (start.x === goal.x && start.y === goal.y && from.z === goalZ) return [];
    const plan = (x, y) => Math.max(Math.abs(goal.x - x), Math.abs(goal.y - y));
    const progress = (x, y, z) => plan(x, y) + Math.abs(goalZ - z);
    const run = (maxSteps, gap) => search(from, map, { ...options, maxSteps }, {
      h: options.fly ? (x, y, z) => Math.max(plan(x, y), Math.abs(goalZ - z)) : plan,
      progress,
      goal: stopAdj
        ? c => { const d = combatDistance({ x: c.x, y: c.y, z: c.z, sizeCells: n }, stopAdj); return d >= 1 && d <= gap; }
        : c => c.x === goal.x && c.y === goal.y && c.z === goalZ,
    });
    const budget = options.maxSteps != null ? options.maxSteps : Infinity;
    let r = run(budget, 1);
    if (r.found) return trace(r.found, map, options.fly);
    if (budget < Infinity && r.capped && needsRoute(map)) {
      const whole = run(Infinity, 1);
      if (whole.found) return trim(trace(whole.found, map, options.fly), budget);
    }
    const aloft = stopAdj && isAirborne(map, stopAdj);
    if (stopAdj && options.reach > 1) {
      const far = run(budget, options.reach);
      if (far.found) return trace(far.found, map, options.fly);
    }
    if ((r.capped || aloft) && r.near && r.nearP < progress(from.x, from.y, from.z)) return trace(r.near, map, options.fly);
    return [];
  }

  CrucibleSpatial.findPath = findPath;

  // Range of an action in cells, as canAttackFrom judges it.
  function attackNeed(action) {
    return (typeof action.range === 'number') ? action.range
      : (Array.isArray(action.range) && typeof action.range[0] === 'number')
        ? Math.max(1, Math.floor(action.range[0] / 5))
        : (action.actionRange === 'ranged') ? 6
          : (typeof action.reach === 'number') ? Math.max(1, Math.floor(action.reach / 5))
            : 1;
  }

  // Combined gate: dist <= need AND (melee || hasLineOfSight to target).
  // Returns true if the attacker at (c.x, c.y, c.z) can hit target with action.
  function canAttackFrom(c, target, action, map) {
    if (!c || !target) return false;
    const need = attackNeed(action);
    // v3.8: footprint-aware edge-to-edge distance between the two combatants.
    // c may be a bare {x,y} candidate cell (findShootingCell) — combatDistance
    // treats a missing sizeCells as 1.
    if (combatDistance(c, target) > need) return false;
    // Ranged attacks need LOS. Melee at reach 1 doesn't.
    if (action.actionRange === 'ranged' || need > 1) {
      return hasLineOfSight(map, c, target);
    }
    return true;
  }
  CrucibleSpatial.canAttackFrom = canAttackFrom;

  // Find the shortest path from start to ANY cell that satisfies
  // canAttackFrom(cell, target, action, map). maxSteps caps the search.
  // Returns { path, cell } or null if no valid shooting cell within budget;
  // { …, partial:true } when the budget ran out while getting closer.
  function findShootingCell(start, target, action, map, options) {
    options = options || {};
    const n = (typeof options.sizeCells === 'number' && options.sizeCells >= 1)
      ? Math.floor(options.sizeCells) : 1;
    const from = { x: start.x, y: start.y,
                   z: typeof start.z === 'number' ? start.z : groundUnder(map, start.x, start.y, n) };
    const at = c => ({ x: c.x, y: c.y, z: c.z, sizeCells: n });
    // Quick win: already in a valid spot.
    if (canAttackFrom(at(from), target, action, map)) return { path: [], cell: start };
    const need = (typeof action.range === 'number') ? action.range
      : (action.actionRange === 'ranged') ? 6 : 1;
    const tz = typeof target.z === 'number' ? target.z : 0;
    // Distance to target minus the attacker's range: never overestimates, so
    // detours for line of sight are still found.
    const left = (x, y) => Math.max(0, Math.max(Math.abs(target.x - x), Math.abs(target.y - y)) - need);
    const progress = (x, y, z) => left(x, y) + Math.max(0, Math.abs(tz - z) - need);
    const run = maxSteps => search(from, map, { ...options, maxSteps },
      { h: left, progress, goal: c => canAttackFrom(at(c), target, action, map) });
    const pack = (node, extra) => {
      const path = trace(node, map, options.fly);
      return { path, cell: path[path.length - 1] || start, ...extra };
    };
    const budget = options.maxSteps != null ? options.maxSteps : Infinity;
    const r = run(budget);
    if (r.found) return pack(r.found);
    if (budget < Infinity && r.capped && needsRoute(map)) {
      const whole = run(Infinity);
      if (whole.found) {
        const path = trim(trace(whole.found, map, options.fly), budget);
        return path.length ? { path, cell: path[path.length - 1], partial: true } : null;
      }
    }
    const aloft = isAirborne(map, target);
    if ((r.capped || aloft) && r.near && r.nearP < progress(from.x, from.y, from.z)) return pack(r.near, { partial: true });
    return null;
  }
  CrucibleSpatial.findShootingCell = findShootingCell;

  // v3.4: Find the best retreat cell reachable within maxSteps — the cell that
  // maximizes the minimum distance to any living enemy.
  //   options.requireLosTo — a combatant the retreater still needs to see
  //     (e.g. a ranged attacker's target); cells without LOS to it are excluded.
  //   options.keepWithin — with requireLosTo, stay within this many cells of it.
  //   options.enough — no spot counts as safer than this distance, so the
  //     cheapest one that far away wins instead of the farthest.
  //   options.occupied / maxSteps / sizeCells / fly / climb as for findPath.
  // Deterministic tiebreak: larger min-dist, then lower cost, then lower y,
  // then lower x. Returns { path, cell, minEnemyDist } or null when nothing
  // reachable strictly improves on staying put.
  function findRetreatCell(start, enemies, map, options) {
    options = options || {};
    const maxSteps = options.maxSteps != null ? options.maxSteps : Infinity;
    const watch = options.requireLosTo || null;
    const n = options.sizeCells || 1;
    const living = (enemies || []).filter(e => e && !e.dead && !e.downed
                                               && typeof e.x === 'number');
    if (maxSteps <= 0 || !living.length) return null;
    const from = { x: start.x, y: start.y,
                   z: typeof start.z === 'number' ? start.z : groundUnder(map, start.x, start.y, n) };
    const safety = c => {
      let m = Infinity;
      const body = { x: c.x, y: c.y, z: c.z, sizeCells: n };
      for (const e of living) m = Math.min(m, combatDistance(body, e));
      return options.enough ? Math.min(m, options.enough) : m;
    };
    const fits = c => {
      if (!watch) return true;
      const body = { x: c.x, y: c.y, z: c.z, sizeCells: n };
      return (options.keepWithin == null || combatDistance(body, watch) <= options.keepWithin)
        && hasLineOfSight(map, body, watch);
    };
    const now = safety(from);
    let best = null;
    const consider = c => {
      if (c.g <= 0) return;                         // staying put is not a retreat
      const min = safety(c);
      if (min <= now) return;                       // must strictly improve safety
      if (best && !(min > best.min || (min === best.min && (c.g < best.node.g
          || (c.g === best.node.g && (c.y < best.node.y || (c.y === best.node.y && c.x < best.node.x))))))) return;
      if (!fits(c)) return;
      best = { node: c, min };
    };

    if (options.fly) {
      // The air is too big to flood: try spots on a ring around the start.
      const top = mapInfo(map).top;
      const seen = new Set(), spots = [];
      const reach = Math.min(maxSteps, Math.max(map.width, map.height, top));
      for (const frac of [1, 0.5, 0.25]) {
        const d = Math.max(1, Math.round(reach * frac));
        for (const [dx, dy] of [[0, 0], ...STEPS8]) {
          for (const up of [d, Math.round(d / 2), 0]) {
            const x = Math.max(0, Math.min(map.width - n, from.x + dx * d));
            const y = Math.max(0, Math.min(map.height - n, from.y + dy * d));
            const g = groundUnder(map, x, y, n);
            const z = Math.max(g, Math.min(top - n, from.z + up));
            const k = x + ',' + y + ',' + z;
            if (seen.has(k) || (x === from.x && y === from.y && z === from.z)) continue;
            seen.add(k);
            const body = { x, y, z, g: Math.max(Math.abs(x - from.x), Math.abs(y - from.y), Math.abs(z - from.z)) };
            const min = safety(body);
            if (min > now) spots.push({ body, min });
          }
        }
      }
      spots.sort((a, b) => b.min - a.min || a.body.g - b.body.g || a.body.y - b.body.y || a.body.x - b.body.x);
      for (const s of spots) {
        if (!fits(s.body)) continue;
        const path = findPath(from, s.body, map, { ...options, stopWhenAdjacent: null, reach: 0 });
        const end = path[path.length - 1];
        if (!end || end.x !== s.body.x || end.y !== s.body.y || end.z !== s.body.z) continue;
        return { path, cell: end, minEnemyDist: s.min };
      }
      return null;
    }

    search(from, map, options, { h: () => 0, visit: consider });
    if (!best) return null;
    const path = trace(best.node, map, false);
    return { path, cell: path[path.length - 1], minEnemyDist: best.min };
  }
  CrucibleSpatial.findRetreatCell = findRetreatCell;

  // Nearest place a falling body can come down: straight below if that is
  // clear, else the closest free spot around it.
  function landingSpot(map, c, combatants) {
    const n = sizeOf(c), grid = gridFor(map, n), occ = occupancy(combatants, c);
    const ok = (x, y) => {
      if (x < 0 || y < 0 || x + n > map.width || y + n > map.height || !grid.open[y * map.width + x]) return false;
      const z = grid.ground[y * map.width + x];
      if (z > zOf(c)) return false;                 // never "falls" upward
      for (let dy = 0; dy < n; dy++) for (let dx = 0; dx < n; dx++) if (occ.hits(x + dx, y + dy, z, n)) return false;
      return true;
    };
    for (let r = 0; r <= 4; r++) {
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== r || !ok(c.x + dx, c.y + dy)) continue;
          return { x: c.x + dx, y: c.y + dy, z: groundUnder(map, c.x + dx, c.y + dy, n) };
        }
      }
    }
    return { x: c.x, y: c.y, z: groundUnder(map, c.x, c.y, n) };
  }
  CrucibleSpatial.landingSpot = landingSpot;

  // Default layout: place combatants on the map.
  // If override is provided, use explicit positions from it.
  // Otherwise, PCs at y=1, monsters at y=height-2, spread evenly across width.
  function placeCombatants(combatants, map, override) {
    const overridden = new Set();
    if (Array.isArray(override) && override.length > 0) {
      const byId = new Map(override.map(o => [o.id, o]));
      for (const c of combatants) {
        const o = byId.get(c.id);
        if (o) { c.x = o.x; c.y = o.y; if (typeof o.z === 'number') c.z = o.z; overridden.add(c.id); }
      }
    }
    const remaining = combatants.filter(c => !overridden.has(c.id));
    if (remaining.length === 0) { resolveFootprintOverlaps(combatants, map); settle(combatants, map); return; }
    // Default layout: PCs at y=1, monsters at y=height-2. Spread evenly across width.
    const pcs = remaining.filter(c => c.side === 'pc');
    const mons = remaining.filter(c => c.side === 'monster');
    spreadRow(pcs, map.width, 1);
    spreadRow(mons, map.width, map.height - 2);
    // v3.8: large creatures (sizeCells > 1) span multiple cells, so two evenly
    // spread anchors can overlap. Nudge anchors right (then clamp in-bounds) so
    // no two footprints collide.
    resolveFootprintOverlaps(combatants, map);
    settle(combatants, map);
  }

  // Give everyone a height: on the ground, or, for a flier placed in the air,
  // that far up (o.z is height above the ground under it).
  function settle(combatants, map) {
    for (const c of combatants) {
      if (typeof c.x !== 'number' || typeof c.y !== 'number') continue;
      const n = sizeOf(c), g = groundUnder(map, c.x, c.y, n);
      const up = c.flySpeed > 0 && c.z > 0 ? Math.floor(c.z) : 0;
      c.z = up ? Math.max(g, Math.min(mapInfo(map).top - n, g + up)) : g;
    }
  }

  // Push each combatant's anchor right until its N×N footprint clears every
  // already-placed footprint and stays in-bounds. Deterministic scan order
  // (as given); a pragmatic fallback, not an optimal packing.
  function resolveFootprintOverlaps(combatants, map) {
    const claimed = new Set();
    const clampAnchor = (v, n) => Math.max(0, Math.min(v, (n - 1)));
    for (const c of combatants) {
      if (typeof c.x !== 'number' || typeof c.y !== 'number') continue;
      const n = sizeOf(c);
      c.x = clampAnchor(c.x, map.width - n + 1 > 0 ? map.width - n + 1 : 1);
      c.y = clampAnchor(c.y, map.height - n + 1 > 0 ? map.height - n + 1 : 1);
      const fits = (ax, ay) => {
        for (let dy = 0; dy < n; dy++) {
          for (let dx = 0; dx < n; dx++) {
            const cx = ax + dx, cy = ay + dy;
            if (cx < 0 || cx >= map.width || cy < 0 || cy >= map.height) return false;
            if (claimed.has(cx + ',' + cy)) return false;
            if (isWall(map, cx, cy)) return false;
          }
        }
        return true;
      };
      // Scan right along the row, then wrap to x=0, bounded by map width.
      let placed = false;
      for (let attempt = 0; attempt < map.width && !placed; attempt++) {
        const ax = (c.x + attempt) % Math.max(1, map.width - n + 1);
        if (fits(ax, c.y)) { c.x = ax; placed = true; }
      }
      // Give up gracefully: keep clamped anchor even if it overlaps (tiny maps).
      for (const cell of footprintCells(c)) claimed.add(cell.x + ',' + cell.y);
    }
  }
  CrucibleSpatial.resolveFootprintOverlaps = resolveFootprintOverlaps;

  function spreadRow(group, width, y) {
    const n = group.length;
    if (n === 0) return;
    if (n === 1) { group[0].x = Math.floor(width / 2); group[0].y = y; return; }
    // Evenly spaced positions. For n=2 on width=10: indices 0..1 map to x ≈ 3.3 and 6.6.
    for (let i = 0; i < n; i++) {
      group[i].x = Math.floor((width - 1) * (i + 1) / (n + 1));
      group[i].y = y;
    }
  }

  CrucibleSpatial.placeCombatants = placeCombatants;

  function computeThreat(combatants) {
    for (const c of combatants) {
      c.threat = threatScore(c);
    }
  }

  function threatScore(c) {
    const dpr = estimateDPR(c);
    const hpFactor = Math.max(1, c.hp || c.maxHp || 1);
    // Sqrt so a tank doesn't run away with the metric; DPR weighted more.
    return dpr * Math.sqrt(hpFactor);
  }

  function estimateDPR(c) {
    // Pick the first action with a damage block as a rough proxy.
    let actions = [];
    if (c.pm && Array.isArray(c.pm.actions)) actions = c.pm.actions;
    else if (c.monster && Array.isArray(c.monster.parsedActions)) actions = c.monster.parsedActions;
    for (const a of actions) {
      const dmg = a.damage || (Array.isArray(a.damage) ? a.damage[0] : null);
      if (!dmg) continue;
      if (Array.isArray(dmg)) {
        let total = 0;
        for (const d of dmg) total += diceAverage(d.dice) + (Number(d.mod) || 0);
        return total;
      }
      return diceAverage(dmg.dice) + (Number(dmg.mod) || 0);
    }
    return 1;
  }

  function diceAverage(formula) {
    // '1d6', '2d6', '1d8+1', etc. Strip flat mod (we add it separately).
    if (!formula) return 0;
    const m = /^(\d+)d(\d+)/.exec(String(formula));
    if (!m) return 0;
    const count = parseInt(m[1], 10);
    const sides = parseInt(m[2], 10);
    return count * (sides + 1) / 2;
  }

  CrucibleSpatial.computeThreat = computeThreat;
  CrucibleSpatial.diceAverage = diceAverage;  // exposed for expectedDamage in Phase 2

  function sphereCells(origin, radius) {
    const r = Math.max(0, Math.floor(radius));
    const out = [];
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        out.push({ x: origin.x + dx, y: origin.y + dy });
      }
    }
    return out;
  }
  CrucibleSpatial.sphereCells = sphereCells;

  function cubeCells(origin, side) {
    const s = Math.max(1, Math.floor(side));
    const out = [];
    for (let dy = 0; dy < s; dy++) {
      for (let dx = 0; dx < s; dx++) {
        out.push({ x: origin.x + dx, y: origin.y + dy });
      }
    }
    return out;
  }
  CrucibleSpatial.cubeCells = cubeCells;

  function lineCells(origin, direction, length) {
    const len = Math.max(0, Math.floor(length));
    if (len === 0 || (direction.dx === 0 && direction.dy === 0)) return [];
    const out = [];
    for (let i = 1; i <= len; i++) {
      out.push({ x: origin.x + direction.dx * i, y: origin.y + direction.dy * i });
    }
    return out;
  }
  CrucibleSpatial.lineCells = lineCells;

  // 5e RAW cone: at distance d (1..length), the cone is d cells wide
  // perpendicular to direction. Asymmetric for even d.
  function coneCells(origin, direction, length) {
    const len = Math.max(0, Math.floor(length));
    if (len === 0 || (direction.dx === 0 && direction.dy === 0)) return [];
    const out = [];
    const px = -direction.dy, py = direction.dx;
    for (let d = 1; d <= len; d++) {
      const halfMin = Math.floor((d - 1) / 2);
      const halfMax = d - 1 - halfMin;
      for (let w = -halfMin; w <= halfMax; w++) {
        const x = origin.x + direction.dx * d + px * w;
        const y = origin.y + direction.dy * d + py * w;
        out.push({ x, y });
      }
    }
    return out;
  }
  CrucibleSpatial.coneCells = coneCells;

  // ─────────── v4.1: scenario placement generator ───────────
  // Generates starting positions for a tactical setup. Pure + deterministic
  // given `rng` (a () => [0,1) function). tokens: [{ id, side:'pc'|'monster',
  // sizeCells }]. Returns [{ id, x, y }] — every token placed on a free,
  // non-wall cell with its whole footprint in bounds and non-overlapping.
  // Scenarios:
  //   'straight-on' — opposing bands on opposite edges (classic assault)
  //   'ambush'      — PCs in a marching cluster; monsters close, in a 180°
  //                   arc from a random direction (they spring the trap)
  //   'surrounded'  — PCs tight in the middle; monsters ring them evenly
  //   'flanked'     — monsters split into two groups on opposite sides
  //   'scattered'   — everyone at uniform random free cells (chaotic melee)
  function generatePlacements(scenario, tokens, map, rng) {
    rng = rng || Math.random;
    const claimed = new Set();
    const w = map.width, h = map.height;

    const fits = (x, y, n) => {
      for (let dy = 0; dy < n; dy++) {
        for (let dx = 0; dx < n; dx++) {
          const cx = x + dx, cy = y + dy;
          if (cx < 0 || cy < 0 || cx >= w || cy >= h) return false;
          if (isWall(map, cx, cy)) return false;
          if (claimed.has(cx + ',' + cy)) return false;
        }
      }
      return true;
    };
    const claim = (x, y, n) => {
      for (let dy = 0; dy < n; dy++) for (let dx = 0; dx < n; dx++) claimed.add((x+dx) + ',' + (y+dy));
    };
    // Place as close to (tx,ty) as possible: expanding Chebyshev ring search
    // (deterministic scan order inside each ring).
    const placeNear = (out, token, tx, ty) => {
      const n = token.sizeCells || 1;
      tx = Math.round(tx); ty = Math.round(ty);
      for (let r = 0; r < Math.max(w, h); r++) {
        for (let dy = -r; dy <= r; dy++) {
          for (let dx = -r; dx <= r; dx++) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
            const x = tx + dx, y = ty + dy;
            if (fits(x, y, n)) { claim(x, y, n); out.push({ id: token.id, x, y }); return true; }
          }
        }
      }
      return false;   // pathological map (all walls) — token left unplaced
    };

    const pcs  = tokens.filter(t => t.side === 'pc');
    const mons = tokens.filter(t => t.side !== 'pc');
    const out = [];
    const cx = (w - 1) / 2, cy = (h - 1) / 2;
    const jitter = (span) => (rng() * 2 - 1) * span;

    // PC cluster used by ambush/surrounded/flanked: a tight column near center.
    const clusterPcs = () => {
      pcs.forEach((t, i) => {
        placeNear(out, t, cx + jitter(1), cy - (pcs.length - 1) / 2 + i + jitter(0.5));
      });
    };
    const ringMonsters = (radius, arcStart, arcSpan) => {
      mons.forEach((t, i) => {
        const theta = arcStart + arcSpan * ((i + 0.5) / mons.length) + jitter(arcSpan * 0.06);
        placeNear(out, t, cx + Math.cos(theta) * radius, cy + Math.sin(theta) * radius);
      });
    };

    if (scenario === 'ambush') {
      clusterPcs();
      const dir = rng() * Math.PI * 2;
      ringMonsters(Math.min(4, Math.min(w, h) / 3), dir - Math.PI / 2, Math.PI);
    } else if (scenario === 'surrounded') {
      clusterPcs();
      ringMonsters(Math.max(3, Math.min(w, h) * 0.35), rng() * Math.PI * 2, Math.PI * 2);
    } else if (scenario === 'flanked') {
      clusterPcs();
      const horizontal = rng() < 0.5;
      mons.forEach((t, i) => {
        const left = i < Math.ceil(mons.length / 2);
        const edgeX = horizontal ? (left ? 1 : w - 2) : cx + jitter(w * 0.2);
        const edgeY = horizontal ? cy + jitter(h * 0.2) : (left ? 1 : h - 2);
        placeNear(out, t, edgeX, edgeY);
      });
    } else if (scenario === 'scattered') {
      for (const t of tokens) placeNear(out, t, rng() * (w - 1), rng() * (h - 1));
    } else {
      // 'straight-on' (default): opposing bands on the left/right edges.
      pcs.forEach((t, i) => {
        placeNear(out, t, 1 + jitter(0.5), cy - (pcs.length - 1) / 2 + i + jitter(0.5));
      });
      mons.forEach((t, i) => {
        placeNear(out, t, w - 2 + jitter(0.5), cy - (mons.length - 1) / 2 + i + jitter(0.5));
      });
    }
    return out;
  }
  CrucibleSpatial.generatePlacements = generatePlacements;

  // ─────────── Ready-made landscapes ───────────
  // Ground levels (in 5-ft steps) for a w×h map. Heights that matter are 10 ft
  // or more: high enough to need climbing and to hurt when you fall.
  const LANDSCAPES = {
    flat:     () => 0,
    hill:     (x, y, w, h) => {
      const r = Math.hypot((x + 0.5 - w / 2) / (w * 0.42), (y + 0.5 - h / 2) / (h * 0.42));
      return Math.max(0, Math.round(5 * (1 - r)));
    },
    // A 20-ft cliff across the middle with one ramp up it.
    cliff:    (x, y, w, h) => {
      const edge = Math.floor(h * 0.55), mid = Math.floor(w * 0.7);
      if (y >= edge) return 4;
      const up = 4 - (edge - y);
      return Math.abs(x - mid) <= 1 && up > 0 ? up : 0;
    },
    // 20 ft deep, crossed by one bridge.
    ravine:   (x, y, w, h) => {
      const mid = h / 2 + Math.sin(x / 2.5) * 1.2, half = Math.max(1.5, h * 0.1);
      const bridge = Math.abs(x - Math.floor(w / 2)) <= 0.5;
      return Math.abs(y + 0.5 - mid) <= half && !bridge ? -4 : 0;
    },
    // A square keep, 15 ft up, with steps on one side.
    tower:    (x, y, w, h) => {
      const cx = Math.floor(w / 2), cy = Math.floor(h / 2), r = Math.max(2, Math.floor(Math.min(w, h) * 0.17));
      if (Math.abs(x - cx) <= r && Math.abs(y - cy) <= r) return 3;
      const out = cy - r - y;
      return Math.abs(x - cx) <= 1 && out > 0 && out < 3 ? 3 - out : 0;
    },
    terraces: (x, y, w, h) => Math.floor(y / Math.max(1, h / 5)),
  };
  CrucibleSpatial.landscape = (kind, w, h) => Array.from({ length: h }, (_, y) =>
    Array.from({ length: w }, (_, x) => (LANDSCAPES[kind] || LANDSCAPES.flat)(x, y, w, h)));

  // ─────────── Areas of effect in 3D ───────────
  // Shapes, sizes in cells:
  //   sphere   — everything within `size` of the point, any direction
  //   cube     — `size` on a side, resting on the point
  //   cylinder — sphere footprint, `height` tall (default 8)
  //   emanation— everything within `size` of the caster's body
  //   cone     — from the caster, as wide as it is long at any distance
  //   line     — from the caster, `width` across (default 1)
  // Cones and lines may point anywhere, so a flier can breathe downward.

  // Where a cone or line leaves the caster's body.
  function muzzle(c, dir) {
    const n = sizeOf(c), len = Math.hypot(dir.dx, dir.dy, dir.dz || 0) || 1;
    const u = { x: dir.dx / len, y: dir.dy / len, z: (dir.dz || 0) / len };
    return { x: c.x + n / 2, y: c.y + n / 2, z: zOf(c) + n / 2, u,
             skip: (n / 2) / Math.max(Math.abs(u.x), Math.abs(u.y), Math.abs(u.z)) };
  }
  function inBeam(m, action, px, py, pz) {
    const x = px - m.x, y = py - m.y, z = pz - m.z;
    const along = x * m.u.x + y * m.u.y + z * m.u.z, t = along - m.skip;
    if (t <= 0 || t > action.size) return false;
    const off = Math.sqrt(Math.max(0, x * x + y * y + z * z - along * along));
    return off <= (action.shape === 'line' ? Math.max(1, action.width || 1) / 2 + 0.1 : t / 2 + 0.25);
  }

  // Does the area catch any part of t?
  function areaHits(action, point, t) {
    const n = sizeOf(t), z = zOf(t), pz = zOf(point), size = Math.max(0, Math.floor(action.size || 0));
    switch (action.shape) {
      case 'sphere': return combatDistance(point, t) <= size;
      case 'emanation': return combatDistance(point.from || point, t) <= size;
      case 'cylinder':
        return Math.max(axisGap(point.x, point.x, t.x, t.x + n - 1), axisGap(point.y, point.y, t.y, t.y + n - 1)) <= size
          && axisGap(pz, pz + (action.height || 8) - 1, z, z + n - 1) === 0;
      case 'cube': {
        const s = Math.max(1, size) - 1;
        return axisGap(point.x, point.x + s, t.x, t.x + n - 1) === 0
          && axisGap(point.y, point.y + s, t.y, t.y + n - 1) === 0
          && axisGap(pz, pz + s, z, z + n - 1) === 0;
      }
      case 'cone':
      case 'line': {
        const m = muzzle(point.from || point, point.dir);
        for (let dz = 0; dz < n; dz++) for (let dy = 0; dy < n; dy++) for (let dx = 0; dx < n; dx++) {
          if (inBeam(m, action, t.x + dx + 0.5, t.y + dy + 0.5, z + dz + 0.5)) return true;
        }
        return false;
      }
    }
    return false;
  }
  CrucibleSpatial.areaHits = areaHits;

  // Map cells the area touches at ground or beam level, for drawing.
  function areaCells(action, point, map) {
    const out = [], size = Math.max(0, Math.floor(action.size || 0));
    const body = point.from || point, r = size + sizeOf(body) + 1;
    const m = (action.shape === 'cone' || action.shape === 'line') ? muzzle(body, point.dir) : null;
    for (let y = Math.max(0, body.y - r, point.y - r); y <= Math.min(map.height - 1, point.y + r); y++) {
      for (let x = Math.max(0, body.x - r, point.x - r); x <= Math.min(map.width - 1, point.x + r); x++) {
        let hit;
        if (m) {
          const flat = m.u.x * m.u.x + m.u.y * m.u.y;
          const t = flat > 1e-6 ? ((x + 0.5 - m.x) * m.u.x + (y + 0.5 - m.y) * m.u.y) / flat : 0;
          hit = inBeam(m, action, x + 0.5, y + 0.5, m.z + m.u.z * t)
             || inBeam(m, action, x + 0.5, y + 0.5, groundAt(map, x, y) + 0.5);
        } else hit = areaHits(action, point, { x, y, z: zOf(point) });
        if (hit && !(m && inBody(body, x, y))) out.push({ x, y });
      }
    }
    return out;
  }
  CrucibleSpatial.areaCells = areaCells;

  // Every spot worth aiming at. Without `foes`, the full grid of legal points
  // (cones and lines: the eight compass directions). With foes, only points
  // that could catch one of them, at every height that matters, and cones and
  // lines also aim straight at each foe.
  function enumerateCastPoints(attacker, action, map, foes) {
    const range = action.range || 0;
    const shape = action.shape;
    const from = { x: attacker.x, y: attacker.y, z: zOf(attacker), sizeCells: sizeOf(attacker) };
    if (shape === 'emanation') return [{ x: from.x, y: from.y, z: from.z, from }];
    if (shape === 'cone' || shape === 'line') {
      const out = [];
      const aim = dir => out.push(foes ? { x: from.x, y: from.y, z: from.z, from, dir } : { x: attacker.x, y: attacker.y, dir });
      for (const [dx, dy] of STEPS8) aim({ dx, dy });
      for (const t of (foes || [])) {
        const half = sizeOf(t) / 2, mine = from.sizeCells / 2;
        const dir = { dx: t.x + half - from.x - mine, dy: t.y + half - from.y - mine, dz: zOf(t) + half - from.z - mine };
        if (dir.dx || dir.dy || dir.dz) aim(dir);
      }
      return out;
    }
    const out = [];
    const size = Math.max(0, Math.floor(action.size || 0));
    const n = from.sizeCells;
    // Heights to try: the ground, and level with anyone who is off it.
    const levels = new Set();
    for (const t of (foes || [])) if (isAirborne(map, t)) levels.add(zOf(t));
    for (let y = Math.max(0, from.y - range); y <= Math.min(map.height - 1, from.y + n - 1 + range); y++) {
      for (let x = Math.max(0, from.x - range); x <= Math.min(map.width - 1, from.x + n - 1 + range); x++) {
        if (!foes) { out.push({ x, y }); continue; }
        if (!foes.some(t => axisGap(x - size, x + size, t.x, t.x + sizeOf(t) - 1) === 0
                         && axisGap(y - size, y + size, t.y, t.y + sizeOf(t) - 1) === 0)) continue;
        const g = groundAt(map, x, y);
        for (const z of new Set([g, ...levels])) {
          const p = { x, y, z };
          if (z >= g && combatDistance(p, from) <= range) out.push(p);
        }
      }
    }
    return out;
  }
  CrucibleSpatial.enumerateCastPoints = enumerateCastPoints;

  function combatantsAt(cells, combatants) {
    const set = new Set(cells.map(c => c.x + ',' + c.y));
    return combatants.filter(c => !c.dead && !c.downed
      && footprintCells(c).some(f => set.has(f.x + ',' + f.y)));
  }
  CrucibleSpatial.combatantsAt = combatantsAt;

  function expectedDamage(action) {
    if (!action) return 0;
    if (action.kind === 'save' && Array.isArray(action.damageOnFail)) {
      let fail = 0;
      for (const d of action.damageOnFail) fail += diceAverage(d.dice) + (Number(d.mod) || 0);
      return action.halfOnSave ? (fail + fail / 2) / 2 : fail / 2;
    }
    const dmg = action.damage;
    if (dmg && dmg.dice) return diceAverage(dmg.dice) + (Number(dmg.mod) || 0);
    if (Array.isArray(action.damage)) {
      let total = 0;
      for (const d of action.damage) total += diceAverage(d.dice) + (Number(d.mod) || 0);
      return total;
    }
    return 0;
  }
  CrucibleSpatial.expectedDamage = expectedDamage;

  // Tunable scorer coefficients. Exposed for hand-tuning + tactics.aiHint
  // weighting in Phase 6. Defaults match the spec's starting values.
  const SCORER_WEIGHTS = {
    distance:  -0.5,
    lowHpInv:   1.0,
    threat:     0.3,
    ooaPath:   -2.0,
    rangedInMelee: -1.5,
  };
  CrucibleSpatial.SCORER_WEIGHTS = SCORER_WEIGHTS;

  // Out of reach for good: in the air, higher than a melee attack can stretch,
  // and the attacker has no wings.
  function isBeyondReach(attacker, target, need, map) {
    // Someone clinging to a cliff can be climbed up to; only wings count.
    if (!map || attacker.flySpeed > 0 || !(target.flySpeed > 0) || !isAirborne(map, target)) return false;
    let g = -Infinity;
    const r = need, n = sizeOf(target), m = sizeOf(attacker);
    for (let y = target.y - r - m + 1; y < target.y + n + r; y++) {
      for (let x = target.x - r - m + 1; x < target.x + n + r; x++) {
        if (x >= 0 && y >= 0 && x < map.width && y < map.height && !isWall(map, x, y)) g = Math.max(g, groundAt(map, x, y));
      }
    }
    return axisGap(g, g + m - 1, zOf(target), zOf(target) + n - 1) > need;
  }
  CrucibleSpatial.isBeyondReach = isBeyondReach;

  function scoreTarget(target, attacker, action, combatants, map, tactics) {
    const w = applyAiHint(SCORER_WEIGHTS, tactics);
    const dist = chebyshev(attacker, target);
    const need = attackNeed(action), melee = need <= 3 && action.actionRange !== 'ranged';
    // A swordsman ignores the dragon overhead while there is anything to hit.
    const futile = melee && !action.shape && isBeyondReach(attacker, target, need, map) ? 1 : 0;
    const ooaPath = !futile && provokesOoAOnPath(attacker, target, combatants, map) ? 1 : 0;
    const rangedInMelee = (action.actionRange === 'ranged' && dist <= 1) ? 1 : 0;
    return (
      w.distance      * dist
    + w.lowHpInv      * (1 / Math.max(1, target.hp))
    + w.threat        * (target.threat || 0)
    + w.ooaPath       * ooaPath
    + w.rangedInMelee * rangedInMelee
    - 1000            * futile
    );
  }
  CrucibleSpatial.scoreTarget = scoreTarget;

  function applyAiHint(weights, tactics) {
    const hint = tactics && tactics.aiHint;
    if (hint === 'focus')    return { ...weights, lowHpInv: weights.lowHpInv * 2 };
    if (hint === 'survival') return { ...weights, threat: weights.threat * 0.5, ooaPath: weights.ooaPath * 2 };
    if (hint === 'spread')   return { ...weights, lowHpInv: weights.lowHpInv * 0.5 };
    return weights;
  }

  function provokesOoAOnPath(attacker, target, combatants, map) {
    // Nobody in the way who could take one? Then there is no need to route.
    const guards = combatants.filter(d => d.side !== attacker.side && !d.dead && !d.downed
      && d.id !== target.id && d.reactionAvailableThisRound);
    if (!guards.length || isBeyondReach(attacker, target, 1, map)) return false;
    const path = findPath(attacker, target, map, { stopWhenAdjacent: target, ...moverOf(attacker) });
    if (path.length === 0) return false;
    // For each cell along the path (including start), check if any other-side
    // combatant with melee reach + available reaction is adjacent to it.
    // We append the target's cell as the implicit final step — the attacker
    // functionally enters target's square to make the melee attack, and that
    // last step is the one that typically leaves a side-blocker's reach when
    // the rest of the path hugs y=0 alongside a blocker at e.g. (3,1).
    const body = p => ({ x: p.x, y: p.y, z: typeof p.z === 'number' ? p.z : zOf(attacker), sizeCells: sizeOf(attacker) });
    const fullPath = [attacker, ...path, target].map(body);
    for (let i = 1; i < fullPath.length; i++) {
      for (const d of guards) {
        const reach = d.naturalReach || 1;
        if (combatDistance(d, fullPath[i - 1]) <= reach && combatDistance(d, fullPath[i]) > reach) return true;
      }
    }
    return false;
  }
  CrucibleSpatial.provokesOoAOnPath = provokesOoAOnPath;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = CrucibleSpatial;
  } else {
    global.CrucibleSpatial = CrucibleSpatial;
  }
})(typeof window !== 'undefined' ? window : globalThis);
