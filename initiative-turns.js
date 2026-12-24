// ═══════════════════════════════════════════════════════════════════════
//  initiative-turns.js — rules for running a monster's turn.
//
//  No DOM, no network, no storage. Loaded (after crucible-parser.js) by:
//   • initiative-dm.html
//   • tests/initiative-turns.test.html
//
//  Exposes window.MonsterTurns. buildKit() turns a bestiary stat block into
//  the buttons the War Table shows; the rest rolls dice and works out what
//  they do. `rng` is always optional and defaults to Math.random.
//
//  Per-combatant bookkeeping lives in c.res (see resources()).
// ═══════════════════════════════════════════════════════════════════════
(function (root) {
  'use strict';

  const Parser = (typeof module !== 'undefined' && module.exports)
    ? require('./crucible-parser.js') : root.CrucibleParser;

  const DAMAGE_TYPES = ['acid','bludgeoning','cold','fire','force','lightning','necrotic',
    'piercing','poison','psychic','radiant','slashing','thunder'];
  const PHYSICAL = ['bludgeoning','piercing','slashing'];
  const ABILITIES = ['str','dex','con','int','wis','cha'];

  const die = (sides, rng) => 1 + Math.floor((rng || Math.random)() * sides);

  // ─────────── Stat block → buttons ───────────
  // "(Recharge 5–6)" | "(3/Day, or 4/Day in Lair)" | "(Recharges after a Long Rest)"
  function limitOf(name) {
    const r = name.match(/\(\s*recharge\s+(\d)/i);
    if (r) return { type: 'recharge', min: +r[1], max: 1 };
    const d = name.match(/\(\s*(\d+)\s*\/\s*day/i);
    if (d) return { type: 'uses', max: +d[1] };
    if (/\(\s*recharges?\s+after/i.test(name)) return { type: 'uses', max: 1 };
    return null;
  }

  // Phrasings the parser yields no damage for: a bare "1 piercing damage",
  // and a choice of type ("7 (1d8 + 3) Necrotic or Radiant damage").
  function looseDamage(body) {
    const m = String(body).match(/\b(\d+)\s*(?:\((\d+d\d+)\s*(?:([+-])\s*(\d+))?\))?\s+([a-z]+)\b[^.]{0,30}?\bdamage/i);
    const type = m && m[5].toLowerCase();
    if (!DAMAGE_TYPES.includes(type)) return [];
    return [m[2] ? { dice: m[2], mod: m[4] ? +(m[3] + m[4]) : 0, type } : { dice: null, mod: +m[1], type }];
  }

  // Stat blocks list damage that only sometimes applies: "or 9 (3d4 + 2) if it
  // moved 30 feet", "If the target is prone, an extra 9 (2d8)", "takes 10 (3d6)
  // at the start of each turn". Tag those so they are offered, not assumed:
  // when = '' (always) | 'extra' (added on top) | 'instead' (replaces the first).
  function tagConditional(body, parts) {
    let at = 0, prevEnd = 0, sentenceEnd = body.length;
    const sentence = from => { const s = body.slice(from).search(/\.(\s|$)/); return s < 0 ? body.length : from + s; };
    return parts.map((p, i) => {
      const token = p.dice || String(p.mod);
      let k = p.dice ? body.indexOf('(' + token, at) : -1;
      if (k < 0) k = body.indexOf(token, at);
      if (k < 0) return Object.assign({}, p, { when: i ? 'extra' : '' });
      const word = body.slice(k).search(/damage/i);
      const end = word < 0 ? k + token.length : k + word + 6;
      const lead = body.slice(prevEnd, k);
      let when = '';
      if (i === 0) sentenceEnd = sentence(end);
      else if (k < sentenceEnd && /\bor\b/i.test(lead)) when = 'instead';
      else if (k > sentenceEnd || /\b(if|instead|when|unless|while)\b/i.test(lead)
        || /^[^.,]{0,25}\b(if|when|while|unless)\b/i.test(body.slice(end))) when = 'extra';
      at = k + token.length;
      prevEnd = end;
      return Object.assign({}, p, { when });
    });
  }

  // Returns { groups:[{key,label,items}], legendaryMax, legendaryResistance,
  // regeneration, magicResistance }. The stat block is not modified; actions
  // the DM corrected in the Crucible (parsedActions) are honoured.
  function buildKit(monster) {
    const m = JSON.parse(JSON.stringify(monster || {}));
    // Scraped text has typographic minus signs and "+ 7" to-hit bonuses.
    ['actions','bonusActions','reactions','legendaryActions','villainActions'].forEach(k => {
      if (Array.isArray(m[k])) m[k].forEach(a => {
        if (a && a.body) a.body = String(a.body).replace(/\u2212/g, '-').replace(/(Roll:\s*[+-])\s+(\d)/g, '$1$2');
      });
    });
    try { Parser.parseAllMonsterActions(m); } catch (e) { m.parsedActions = m.parsedActions || []; }
    const parsed = new Map((m.parsedActions || []).filter(Boolean).map(p => [p.sourceActionName, p]));
    const list = x => (Array.isArray(x) ? x : []).filter(a => a && a.name);

    const item = (group, a) => {
      const body = String(a.body || '');
      let p = parsed.get(a.name);
      if (!p) { try { p = Parser.parseAction(a.name, body, m.abilities, m.pb); } catch (e) { p = null; } }
      p = p || { kind: 'unparsed' };
      const it = { key: group + ':' + a.name, group, name: a.name, body, kind: 'text', cost: 1, limit: limitOf(a.name) };
      it.label = a.name.replace(/\s*\((?:recharge|\d+\s*\/\s*day|costs?\s+\d)[^)]*\)/i, '').trim() || a.name;
      if (p.kind === 'attack' && (p.toHit || /attack roll|to hit/i.test(body) || !body)) {
        it.kind = 'attack';
        it.toHit = p.toHit || 0;
        it.range = p.actionRange || (p.range && !p.reach ? 'ranged' : 'melee');
        it.damage = Array.isArray(p.damage) && p.damage.length ? p.damage : looseDamage(body);
        it.damage = tagConditional(body, it.damage);
        it.rider = p.rider || null;
        // Apply by default only what a plain hit always does.
        const main = body.slice(Math.max(0, body.search(/\bhit:/i))).split(/\.(?:\s|$)/)[0].toLowerCase();
        it.riderSure = !!it.rider && !!it.rider.auto && main.includes(String(it.rider.condition).toLowerCase())
          || !!it.rider && it.rider.condition === 'grappled';
      } else if (p.kind === 'save') {
        it.kind = 'save';
        it.auto = !!p.autoHit;
        it.ability = p.saveAbility || 'dex';
        it.dc = p.saveDc || null;
        it.damage = tagConditional(body, Array.isArray(p.damageOnFail) ? p.damageOnFail : []);
        it.half = !!p.halfOnSave;
        it.condition = p.condition || null;
        it.also = p.also || [];
        it.lasts = p.lasts || null;
      } else if (p.kind === 'heal' && p.heal) {
        it.kind = 'heal';
        it.heal = p.heal;
      } else if (p.kind === 'multiattack' && Array.isArray(p.multiattackPlan)) {
        it.kind = 'multi';
        it.plan = p.multiattackPlan.filter(s => s && s.actionName).map(s => ({
          names: s.options || (s.optionsWeighted ? s.optionsWeighted.map(o => o.actionName) : [s.actionName]),
          count: s.count || 1,
        }));
        if (!it.plan.length) it.kind = 'text';
      }
      return it;
    };

    // Random-effect actions (eye rays): the action itself shows its text, and
    // each option gets a button with its own save and damage.
    const items = (group, arr) => list(arr).flatMap(a => {
      const p = parsed.get(a.name), it = item(group, a);
      if (!p || !Array.isArray(p.menu)) return [it];
      it.kind = 'text'; it.dc = null;
      return [it, ...p.menu.filter(o => o.kind === 'save').map(o => ({
        key: it.key + ': ' + o.sourceActionName, group, name: o.sourceActionName, label: o.sourceActionName, body: '',
        kind: 'save', cost: 1, limit: null, auto: !!o.autoHit, ability: o.saveAbility || 'dex', dc: o.saveDc || null,
        damage: (o.damageOnFail || []).map(d => ({ ...d, when: '' })), half: !!o.halfOnSave, condition: o.condition || null, also: o.also || [], lasts: o.lasts || null,
      }))];
    });

    let legendaryMax = 0;
    const legendary = list(m.legendaryActions).filter(a => {
      const uses = a.name.match(/^legendary\s+actions?\b(?:\s+uses)?\s*:?\s*(\d+)?/i);
      if (uses) legendaryMax = +uses[1] || legendaryMax;
      return !uses;
    }).map(a => {
      const it = item('legendary', a);
      const cost = a.name.match(/costs?\s+(\d)/i);
      it.cost = cost ? +cost[1] : 1;
      return it;
    });
    if (legendary.length && !legendaryMax) legendaryMax = 3;
    // "The dragon makes one Rend attack": point at the real attack.
    const attacks = [...parsed.values()].filter(p => p.kind === 'attack').map(p => p.sourceActionName);
    legendary.forEach(it => {
      if (it.kind !== 'text' && it.kind !== 'multi') return;
      const said = it.body.toLowerCase();
      const names = attacks.filter(n => {
        const bare = n.replace(/\s*\([^)]*\)/g, '').trim().toLowerCase();
        return bare && new RegExp('\\b' + bare.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b[^.]*\\battacks?\\b').test(said);
      });
      if (names.length) {
        it.kind = 'multi';
        it.plan = [{ names, count: /\btwo\b/.test(said) ? 2 : 1 }];
      } else if (it.kind === 'multi') it.kind = 'text';
    });

    const villain = list(m.villainActions).map(a => {
      const it = item('villain', a);
      it.label = it.label.replace(/^Action\s+(\d):\s*/i, '$1. ');
      it.limit = { type: 'uses', max: 1 };
      return it;
    });
    const resist = list(m.traits).map(t => t.name.match(/^legendary\s+resistance\s*\(\s*(\d+)/i)).find(Boolean);

    const regen = m.regeneration && m.regeneration.amount ? m.regeneration : null;
    if (regen) regen.suppressedBy = (regen.suppressedBy || []).map(t => String(t).toLowerCase());

    return {
      groups: [
        { key: 'action',    label: 'Actions',           items: items('action', m.actions) },
        { key: 'bonus',     label: 'Bonus actions',     items: items('bonus', m.bonusActions) },
        { key: 'reaction',  label: 'Reactions',         items: list(m.reactions).map(a => item('reaction', a)) },
        { key: 'legendary', label: 'Legendary actions', items: legendary },
        { key: 'villain',   label: 'Villain actions',   items: villain },
      ].filter(g => g.items.length),
      legendaryMax,
      legendaryResistance: resist ? +resist[1] : 0,
      regeneration: regen,
      magicResistance: list(m.traits).some(t => /^magic resistance/i.test(t.name)),
    };
  }

  // ─────────── Limited abilities ───────────
  // c.res = { used:{key:n}, recharge:{key:minRoll}, legendary:n, resist:n,
  //           did:{attackName:n}, took:[types since its last turn] }
  function resources(c) {
    const r = c.res || (c.res = {});
    r.used = r.used || {}; r.recharge = r.recharge || {}; r.did = r.did || {};
    r.legendary = r.legendary || 0; r.resist = r.resist || 0; r.took = r.took || [];
    return r;
  }
  function usesLeft(c, it) {
    if (!it.limit) return Infinity;
    return Math.max(0, it.limit.max - ((c.res && c.res.used && c.res.used[it.key]) || 0));
  }
  // Mutates c: pay for using `it`.
  function spend(c, it) {
    const r = resources(c);
    if (it.limit) {
      r.used[it.key] = Math.min(it.limit.max, (r.used[it.key] || 0) + 1);
      if (it.limit.type === 'recharge') r.recharge[it.key] = it.limit.min;
    }
    if (it.group === 'legendary') r.legendary += it.cost;
    if (it.group === 'reaction') c.reactionUsed = true;
  }
  function restore(c, it) {
    const r = resources(c);
    delete r.used[it.key]; delete r.recharge[it.key];
  }
  // Mutates c, whose turn is starting. Returns recharge rolls [{key,roll,back}].
  function startTurn(c, rng) {
    const r = resources(c);
    r.legendary = 0;
    r.did = {};
    return Object.keys(r.recharge).map(key => {
      const roll = die(6, rng), back = roll >= r.recharge[key];
      if (back) { delete r.recharge[key]; delete r.used[key]; }
      return { key, roll, back };
    });
  }
  // What regeneration should give, from the damage types taken since the last
  // turn. → { amount, by:[types that weakened or stopped it] }
  function regenNow(regen, took) {
    const by = regen.suppressedBy.filter(t => took.includes(t));
    const stopped = by.length && (regen.reducedTo == null || (regen.stoppedByAll && by.length === regen.suppressedBy.length));
    return { amount: stopped ? 0 : by.length ? regen.reducedTo : regen.amount, by };
  }
  function endTurn(c) { if (c.res) c.res.took = []; }

  // ─────────── Dice ───────────
  function rollDice(dice, rng) {
    const m = String(dice || '').match(/^(\d+)d(\d+)$/i);
    if (!m) return 0;
    let t = 0;
    for (let i = 0; i < Math.min(100, +m[1]); i++) t += die(+m[2], rng);
    return t;
  }
  // mode: 1 advantage, -1 disadvantage, 0 flat.
  function rollD20(mode, rng) {
    const a = die(20, rng);
    if (!mode) return { d20: a, dropped: null };
    const b = die(20, rng), hi = Math.max(a, b), lo = Math.min(a, b);
    return mode > 0 ? { d20: hi, dropped: lo } : { d20: lo, dropped: hi };
  }
  // Turn part i on or off; an 'instead' part swaps with the first one.
  function togglePart(parts, i) {
    parts[i].on = !parts[i].on;
    if (parts[i].when === 'instead') parts[0].on = !parts.some(p => p.when === 'instead' && p.on);
  }
  // Each part keeps its critical dice apart, so Hit ↔ Crit needs no reroll.
  function rollParts(parts, rng) {
    return (parts || []).map(p => ({
      type: p.type || 'untyped',
      when: p.when || '', on: !p.when,
      base: Math.max(0, rollDice(p.dice, rng) + (p.mod || 0)),
      crit: rollDice(p.dice, rng),
    }));
  }

  // ─────────── Attack / save circumstances ───────────
  const has = (c, ...conds) => conds.filter(x => c.conditions.includes(x));
  function attackMode(attacker, target, range) {
    const up = [], down = [];
    has(attacker, 'Invisible').forEach(() => up.push('attacker invisible'));
    has(attacker, 'Blinded', 'Frightened', 'Poisoned', 'Prone', 'Restrained').forEach(x => down.push('attacker ' + x.toLowerCase()));
    has(target, 'Blinded', 'Paralyzed', 'Petrified', 'Restrained', 'Stunned', 'Unconscious').forEach(x => up.push('target ' + x.toLowerCase()));
    has(target, 'Invisible').forEach(() => down.push('target invisible'));
    has(target, 'Prone').forEach(() => (range === 'ranged' ? down : up).push('target prone'));
    return {
      mode: up.length && down.length ? 0 : up.length ? 1 : down.length ? -1 : 0,
      why: up.concat(down).concat(has(attacker, 'Grappled').map(() => 'attacker grappled: disadvantage unless the target is holding them')),
      // Assumes a melee attacker is within 5 feet.
      autoCrit: range !== 'ranged' && has(target, 'Paralyzed', 'Unconscious').length > 0,
    };
  }
  function attackResult(d20, toHit, ac, autoCrit) {
    if (d20 === 1) return 'miss';
    if (d20 === 20) return 'crit';
    if (d20 + toHit < ac) return 'miss';
    return autoCrit ? 'crit' : 'hit';
  }
  function saveMode(c, ability) {
    const auto = (ability === 'str' || ability === 'dex')
      ? has(c, 'Paralyzed', 'Petrified', 'Stunned', 'Unconscious') : [];
    return {
      autoFail: auto.length ? auto[0].toLowerCase() : '',
      mode: ability === 'dex' && has(c, 'Restrained').length ? -1 : 0,
    };
  }
  function saveBonus(monster, ability) {
    const a = monster && monster.abilities && monster.abilities[ability];
    if (!a) return null;
    const v = a.save !== undefined && a.save !== null ? a.save : a.mod;
    return Number.isFinite(+v) ? +v : null;
  }

  // ─────────── Damage types ───────────
  // Bestiary lists are comma-split prose ("bludgeoning", "piercing", "and
  // slashing from nonmagical attacks"), so a qualifier anywhere in the list
  // makes its physical types conditional: reported, never applied.
  function defence(monster, type) {
    const t = String(type || '').toLowerCase();
    const none = { mult: 1, note: '' };
    if (!monster || !DAMAGE_TYPES.includes(t)) return none;
    const look = (...lists) => {
      const all = [].concat(...lists.map(l => Array.isArray(l) ? l : [])).map(x => String(x).toLowerCase());
      if (!all.some(x => new RegExp('\\b' + t + '\\b').test(x))) return 0;
      return PHYSICAL.includes(t) && all.some(x => /non-?magical|mundane|silvered|adamantine|weapons? wielded/.test(x)) ? 2 : 1;
    };
    const imm = look(monster.damageImmunities, monster.immunities);
    if (imm === 1) return { mult: 0, note: 'immune to ' + t };
    const res = look(monster.resistances), vul = look(monster.vulnerabilities);
    if (res === 1 && vul === 1) return none;
    if (res === 1) return { mult: 0.5, note: 'resists ' + t };
    if (vul === 1) return { mult: 2, note: 'vulnerable to ' + t };
    if (imm === 2) return { mult: 1, note: 'may be immune: nonmagical ' + t };
    if (res === 2) return { mult: 1, note: 'may resist: nonmagical ' + t };
    if (vul === 2) return { mult: 1, note: 'may be vulnerable to ' + t };
    return none;
  }
  // parts: [{amount,type}]; opts.half = made the save; opts.scale = the DM's
  // own multiplier, which replaces the stat block. → { total, notes }
  function resolveDamage(monster, parts, opts) {
    const o = opts || {}, notes = [];
    let total = 0;
    // Petrified: resistance to everything, unless the DM set the amount.
    const stone = o.petrified && (o.scale === undefined || o.scale === null);
    if (stone) notes.push('petrified: resists all damage');
    parts.forEach(p => {
      const amt = Math.max(0, Math.floor(+p.amount || 0));
      if (!amt) return;
      const d = o.scale === undefined || o.scale === null ? defence(monster, p.type) : { mult: o.scale, note: '' };
      if (stone && d.mult > 0) d.mult = d.mult > 1 ? 1 : 0.5;
      if (d.note && !notes.includes(d.note)) notes.push(d.note);
      total += Math.floor((o.half ? Math.floor(amt / 2) : amt) * d.mult);
    });
    return { total, notes };
  }
  function immuneTo(monster, cond) {
    const list = (monster && Array.isArray(monster.conditionImmunities)) ? monster.conditionImmunities : [];
    const stem = String(cond).toLowerCase().slice(0, 6);   // Exhaustion / exhausted
    return list.some(x => String(x).trim().toLowerCase().startsWith(stem));
  }
  // "14 fire", "14f", "14" → { amount, type }; null if there is no amount.
  function parseAmount(text) {
    const m = String(text).trim().match(/^(\d+)\s*([a-z]*)$/i);
    if (!m) return null;
    const t = m[2].toLowerCase();
    if (!t) return { amount: +m[1], type: '' };
    const hits = DAMAGE_TYPES.filter(x => x.startsWith(t));
    return hits.length ? { amount: +m[1], type: hits[0], ambiguous: hits.length > 1 } : null;
  }

  const api = { DAMAGE_TYPES, ABILITIES, buildKit, limitOf, resources, usesLeft, spend, restore, regenNow,
    startTurn, endTurn, rollDice, rollD20, rollParts, togglePart, attackMode, attackResult, saveMode, saveBonus,
    defence, resolveDamage, immuneTo, parseAmount };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.MonsterTurns = api;
})(typeof window !== 'undefined' ? window : globalThis);
