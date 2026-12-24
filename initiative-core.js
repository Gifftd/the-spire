// ═══════════════════════════════════════════════════════════════════════
//  initiative-core.js — pure combat rules for the War Table.
//
//  No DOM, no network, no storage. Loaded by:
//   • initiative-dm.html
//   • tests/initiative-core.test.html
//
//  Exposes window.InitiativeCore. "state" below is the tracker's
//  { round, activeIndex, combatants } object; functions that say
//  "mutates" change it in place, everything else is read-only.
// ═══════════════════════════════════════════════════════════════════════
(function (root) {
  'use strict';

  const int = (v, fallback) => {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? n : fallback;
  };

  // Fill in fields that older saves (init_pcs) may lack.
  function normalize(c) {
    const maxHp = Math.max(1, int(c.maxHp, 10));
    const ds = c.deathSaves || {};
    return Object.assign({}, c, {
      name: String(c.name == null ? '' : c.name),
      type: c.type === 'enemy' ? 'enemy' : 'pc',
      init: int(c.init, 0),
      initMod: int(c.initMod, 0),
      maxHp,
      hp: Math.max(0, Math.min(maxHp, int(c.hp, maxHp))),
      tempHp: Math.max(0, int(c.tempHp, 0)),
      ac: int(c.ac, 10),
      conditions: Array.isArray(c.conditions) ? c.conditions.slice() : [],
      condTimers: Object.assign({}, c.condTimers),
      condSaves: Object.assign({}, c.condSaves),     // { cond: { ability, dc } } — repeats the save each turn
      condEnds: Object.assign({}, c.condEnds),       // { cond: { by, name, at:'start'|'end', skip? } }
      deathSaves: { ok: int(ds.ok, 0), fail: int(ds.fail, 0) },
      reactionUsed: !!c.reactionUsed,
      notes: c.notes || '',
      dead: !!c.dead,
      hidden: !!c.hidden,
    });
  }

  // "Out" combatants are skipped by turn order: defeated enemies, and PCs
  // who failed three death saves. A PC at 0 HP still gets a turn (they roll
  // a death save on it).
  function isOut(c) {
    if (c.hp > 0) return false;
    return c.type === 'enemy' || ((c.deathSaves && c.deathSaves.fail) || 0) >= 3;
  }

  // Mutates c. Temp HP soaks first; it still counts as damage taken for
  // concentration. Returns { taken, absorbed, downed, concentrationDC }.
  // crit matters only at 0 HP, where it costs two death saves instead of one.
  function applyDamage(c, amount, crit) {
    const amt = Math.max(0, int(amount, 0));
    const out = { taken: amt, absorbed: 0, downed: false, concentrationDC: null };
    if (!amt) return out;
    out.absorbed = Math.min(c.tempHp || 0, amt);
    c.tempHp = (c.tempHp || 0) - out.absorbed;
    const through = amt - out.absorbed;
    const before = c.hp;
    c.hp = Math.max(0, before - through);
    c.dead = c.hp <= 0;

    if (c.type === 'pc' && through > 0 && c.hp === 0) {
      const ds = c.deathSaves || (c.deathSaves = { ok: 0, fail: 0 });
      // Leftover damage at 0 HP >= max HP is instant death.
      if (through - before >= c.maxHp) ds.fail = 3;
      else if (before === 0) { ds.fail = Math.min(3, ds.fail + (crit ? 2 : 1)); ds.ok = 0; }
    }
    out.downed = before > 0 && c.hp === 0;

    if (c.conditions.includes('Concentration')) {
      if (c.hp === 0) removeCondition(c, 'Concentration');
      else out.concentrationDC = Math.min(30, Math.max(10, Math.floor(amt / 2)));
    }
    return out;
  }

  // Mutates c. Any healing above 0 HP clears death saves.
  function applyHeal(c, amount) {
    const before = c.hp;
    c.hp = Math.min(c.maxHp, c.hp + Math.max(0, int(amount, 0)));
    c.dead = c.hp <= 0;
    if (c.hp > 0) c.deathSaves = { ok: 0, fail: 0 };
    return c.hp - before;
  }

  function removeCondition(c, cond) {
    c.conditions = c.conditions.filter(x => x !== cond);
    ['condTimers', 'condSaves', 'condEnds'].forEach(k => { if (c[k]) delete c[k][cond]; });
  }

  // Mutates c: put conditions on it, with how they end. lasts is what the
  // stat block reader found ({ ends, rounds, … }, see detectLasts); dc and
  // ability are the save that caused it. src is whoever did it. onTurn = it is
  // c's own turn now, which doesn't count toward "its next turn".
  // Returns the names actually added.
  function addConditions(c, names, opts) {
    const o = opts || {}, l = o.lasts || {}, added = [];
    ['condTimers', 'condSaves', 'condEnds'].forEach(k => { c[k] = c[k] || {}; });
    const all = names.filter(Boolean);
    if (all.includes('Unconscious') && !all.includes('Prone')) all.push('Prone');
    all.forEach(cond => {
      if (c.conditions.includes(cond)) return;
      c.conditions.push(cond);
      added.push(cond);
      if (cond === 'Prone' || cond === 'Grappled') return;     // until they stand up / get free
      const extra = o.onTurn ? 1 : 0;
      if (l.ends === 'targetEnd') c.condTimers[cond] = 1 + extra;
      else if (l.ends === 'rounds') c.condTimers[cond] = Math.max(1, l.rounds || 1) + extra;
      else if (l.ends === 'save' && (l.saveDc || o.dc)) c.condSaves[cond] = { ability: l.saveAbility || o.ability || 'con', dc: l.saveDc || o.dc };
      else if (l.ends === 'targetStart') c.condEnds[cond] = { by: c.id, name: c.name, at: 'start' };
      else if ((l.ends === 'sourceStart' || l.ends === 'sourceEnd') && o.src) {
        c.condEnds[cond] = { by: o.src.id, name: o.src.name, at: l.ends === 'sourceStart' ? 'start' : 'end' };
        if (l.ends === 'sourceEnd' && o.srcOnTurn) c.condEnds[cond].skip = 1;
      }
    });
    return added;
  }

  // Mutates list: end what lasts until this creature's turn starts / ends.
  function endOnTurn(list, who, at) {
    const over = [];
    list.forEach(c => Object.keys(c.condEnds || {}).forEach(cond => {
      const e = c.condEnds[cond];
      if (!c.conditions.includes(cond)) { delete c.condEnds[cond]; return; }
      if (String(e.by) !== String(who.id) || e.at !== at) return;
      if (e.skip) { delete e.skip; return; }
      removeCondition(c, cond);
      over.push({ name: c.name, cond });
    }));
    return over;
  }

  // The condition that costs c its turn and reactions, or ''.
  function cannotAct(c) {
    return ['Unconscious', 'Petrified', 'Paralyzed', 'Stunned', 'Incapacitated'].find(x => c.conditions.includes(x)) || '';
  }

  // Mutates c: a death saving throw, from the number on the d20. Returns
  // 'up' | 'stable' | 'dead' | 'ok' | 'fail', or null if none is due.
  function deathSave(c, d20) {
    const ds = c.deathSaves || (c.deathSaves = { ok: 0, fail: 0 });
    if (c.type !== 'pc' || c.hp > 0 || ds.ok >= 3 || ds.fail >= 3) return null;
    if (d20 >= 20) { applyHeal(c, 1); return 'up'; }
    if (d20 >= 10) { ds.ok++; return ds.ok >= 3 ? 'stable' : 'ok'; }
    ds.fail = Math.min(3, ds.fail + (d20 <= 1 ? 2 : 1));
    return ds.fail >= 3 ? 'dead' : 'fail';
  }

  // Highest first; ties go to the higher modifier, then PCs. Stable, so a
  // hand-ordered tie survives a re-sort.
  function compareInit(a, b) {
    return (b.init - a.init)
      || ((b.initMod || 0) - (a.initMod || 0))
      || ((a.type === 'pc' ? 0 : 1) - (b.type === 'pc' ? 0 : 1));
  }

  // Mutates state: runs fn (which may reorder/insert combatants) and keeps
  // the turn on whoever had it.
  function keepingActive(state, fn) {
    const active = state.combatants[state.activeIndex];
    fn();
    const idx = active ? state.combatants.findIndex(c => c.id === active.id) : -1;
    state.activeIndex = idx >= 0 ? idx
      : Math.max(0, Math.min(state.activeIndex, state.combatants.length - 1));
  }

  // Mutates state.
  function sort(state) {
    keepingActive(state, () => state.combatants.sort(compareInit));
  }

  // Mutates state: drop c into its initiative slot without moving the turn.
  function insertByInit(state, c) {
    keepingActive(state, () => {
      const at = state.combatants.findIndex(x => compareInit(x, c) > 0);
      if (at < 0) state.combatants.push(c); else state.combatants.splice(at, 0, c);
    });
  }

  // Mutates state. Removing someone earlier in the order must not skip a
  // turn; removing the active combatant passes the turn to the next one up.
  function remove(state, id, inCombat) {
    const idx = state.combatants.findIndex(c => c.id === id);
    if (idx < 0) return null;
    const [gone] = state.combatants.splice(idx, 1);
    if (idx < state.activeIndex) state.activeIndex--;
    if (state.activeIndex >= state.combatants.length) {
      state.activeIndex = 0;
      if (inCombat && state.combatants.length) state.round++;
    }
    return gone;
  }

  // Mutates state. dir = 1 | -1. Skips "out" combatants. Going forward ticks
  // the leaving combatant's condition timers and refreshes the arriving
  // combatant's reaction. Returns { moved, newRound, expired:[{name,cond}] }.
  function step(state, dir) {
    const list = state.combatants, n = list.length;
    const res = { moved: false, newRound: false, expired: [] };
    if (!n) return res;
    const anyoneUp = list.some(c => !isOut(c));
    let i = state.activeIndex, round = state.round;
    for (let hops = 0; hops < n; hops++) {
      i += dir;
      if (i >= n) { i = 0; round++; }
      if (i < 0)  { i = n - 1; round--; }
      if (round < 1) return res;              // already at the very start
      if (!anyoneUp || !isOut(list[i])) break;
    }
    if (dir > 0) {
      const leaving = list[state.activeIndex];
      if (leaving) res.expired = tickTimers(leaving).concat(endOnTurn(list, leaving, 'end'));
      res.expired = res.expired.concat(endOnTurn(list, list[i], 'start'));
      list[i].reactionUsed = false;
    }
    res.moved = true;
    res.newRound = round > state.round;
    state.activeIndex = i;
    state.round = round;
    return res;
  }

  // Mutates c. A timer of N lasts through the end of N of c's own turns.
  function tickTimers(c) {
    const expired = [];
    Object.keys(c.condTimers || {}).forEach(cond => {
      if (!c.conditions.includes(cond)) { delete c.condTimers[cond]; return; }
      c.condTimers[cond]--;
      if (c.condTimers[cond] <= 0) {
        removeCondition(c, cond);
        expired.push({ name: c.name, cond });
      }
    });
    return expired;
  }

  // Names for `qty` new copies of `base`, continuing any existing numbering
  // so a reinforcement wave never creates a second "Goblin 1".
  function nextNames(base, qty, existing) {
    let max = 0;
    existing.forEach(name => {
      if (name === base) { max = Math.max(max, 1); return; }
      if (!name.startsWith(base + ' ')) return;
      const tail = name.slice(base.length + 1);
      if (/^\d+$/.test(tail)) max = Math.max(max, parseInt(tail, 10));
    });
    if (max === 0 && qty === 1) return [base];
    return Array.from({ length: qty }, (_, i) => `${base} ${max + i + 1}`);
  }

  // The player-safe broadcast. Hidden combatants go out as anonymous
  // { id, hidden } stubs: the worker drops them before any player read, but
  // their presence lets it keep the player notes attached to them.
  // activeIndex indexes the VISIBLE list. While a hidden creature acts,
  // players keep seeing the last visible combatant, so nothing gives the
  // hidden one away; -1 means nobody visible has acted yet.
  function playerView(state, mode) {
    const list = state.combatants;
    const visible = list.filter(c => !c.hidden);
    let active = list[state.activeIndex] || null;
    let round = state.round;
    if (active && active.hidden) {
      const usable = c => !c.hidden && !isOut(c);
      const before = list.slice(0, state.activeIndex).filter(usable);
      if (before.length) active = before[before.length - 1];
      else if (state.round > 1) {
        active = list.filter(usable).pop() || null;
        round = state.round - 1;
      } else active = null;
    }
    return {
      mode,
      round,
      activeIndex: active ? visible.findIndex(c => c.id === active.id) : -1,
      combatants: visible.map(c => {
        const pc = c.type === 'pc';
        const pct = Math.round((c.hp / c.maxHp) * 100);
        const row = {
          id: c.id, name: c.name, type: c.type, init: c.init,
          ac: pc ? c.ac : null,
          hpPct: c.hp > 0 ? Math.max(1, pct) : 0,   // 1/300 HP is not "0%"
          hp: pc ? c.hp : null,
          maxHp: pc ? c.maxHp : null,
          conditions: c.conditions, dead: c.dead,
        };
        if (pc) {
          row.tempHp = c.tempHp || 0;
          row.deathSaves = c.deathSaves;
          if (c.initIn) row.initIn = true;
          if (c.ready) row.ready = true;
          if (c.characterId) row.characterId = c.characterId;
        }
        return row;
      }).concat(list.filter(c => c.hidden).map(c => ({ id: c.id, hidden: true }))),
    };
  }

  const api = {
    normalize, isOut, applyDamage, applyHeal, deathSave, removeCondition, addConditions, cannotAct, compareInit,
    keepingActive, sort, insertByInit, remove, step, tickTimers, nextNames, playerView,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.InitiativeCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
