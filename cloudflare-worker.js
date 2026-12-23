// ═══════════════════════════════════════════════════════════════
//  DnD Companion Worker
//  Handles:
//    1. Discord webhook forwarding
//    2. Initiative state (GET/POST) — KV
//    3. Map data (GET/POST)         — KV  (player-safe + DM-only)
//    4. Characters + claim codes    — KV
//    5. Per-character journals      — KV
//    6. DM account (username/pw)    — KV  (hashed)
//    7. Player login + filtered player_view
//
//  Required worker variables:
//    KV binding:  DND_STORE
//    Secret:      DISCORD_WEBHOOK_URL  (perk submissions from the Ledger)
//    Secret:      DM_TOKEN   (master key — bootstraps DM account,
//                             still accepted on write endpoints if you
//                             prefer to skip the username/password flow)
//
//  Setup the DM account once on the homepage. First-time signup requires
//  DM_TOKEN; after that you log in with the username + password you chose.
// ═══════════════════════════════════════════════════════════════

const CORS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-DM-Token, X-DM-User, X-DM-Pass',
};

// ── Helpers ────────────────────────────────────────────────────
function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...CORS, ...extra, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}
function text(body, status = 200, extra = {}) {
  return new Response(body, { status, headers: { ...CORS, ...extra } });
}
async function kvGet(env, key, fallback) {
  if (!env.DND_STORE) return fallback;
  const raw = await env.DND_STORE.get(key);
  if (!raw) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}
async function kvPut(env, key, obj) {
  if (!env.DND_STORE) return false;
  await env.DND_STORE.put(key, JSON.stringify(obj));
  return true;
}

// Hash a password with a per-account salt using SHA-256.
async function hashPassword(password, salt) {
  const enc = new TextEncoder();
  const data = enc.encode(`${salt}:${password}`);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2,'0')).join('');
}
function randomSalt(len = 16) {
  const arr = new Uint8Array(len);
  crypto.getRandomValues(arr);
  return Array.from(arr).map(b => b.toString(16).padStart(2,'0')).join('');
}
function constantTimeEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// ── DM authentication ─────────────────────────────────────────
// Either:
//   - X-DM-Token matches env.DM_TOKEN (master key, env-only)
//   - X-DM-User + X-DM-Pass match the stored dm_account (preferred everyday auth)
// Legacy fallback: if neither DM_TOKEN nor a dm_account is configured at all,
// writes are allowed (with a warning). This avoids locking you out on first
// run before either is set up.
async function verifyDMAuth(request, env) {
  const headerToken = request.headers.get('X-DM-Token') || '';
  if (env.DM_TOKEN && headerToken && constantTimeEq(headerToken, env.DM_TOKEN)) {
    return { ok: true, via: 'token' };
  }
  const u = request.headers.get('X-DM-User') || '';
  const p = request.headers.get('X-DM-Pass') || '';
  if (u && p) {
    const acct = await kvGet(env, 'dm_account', null);
    if (acct && acct.username === u) {
      const hash = await hashPassword(p, acct.salt);
      if (constantTimeEq(hash, acct.hash)) return { ok: true, via: 'password' };
    }
  }
  // Legacy: nothing configured at all — let it pass with a warning
  const hasToken = !!env.DM_TOKEN;
  const acct = await kvGet(env, 'dm_account', null);
  if (!hasToken && !acct) return { ok: true, via: 'legacy', warning: 'Worker has no DM_TOKEN and no dm_account — writes are unprotected.' };
  return { ok: false };
}

// ─── Player auth ───────────────────────────────────────────────────
// Mirrors the inline validation used in character_login + brew handlers.
// Returns { ok: true, character } or { ok: false, error: '<reason>' }.
// Uses the SAME shape as DM auth so handlers can branch uniformly.
// The initiative page is polled every few seconds by everyone at the table,
// so its character lookups share a short-lived copy to save KV reads. A code
// that doesn't match the copy is always re-checked against KV, so a newly
// issued code works at once (a revoked one can linger here for 30 seconds,
// for reading the turn order only).
let pollChars = { at: 0, list: [] };
async function charactersForPoll(env, fresh) {
  if (fresh || Date.now() - pollChars.at > 30000) {
    pollChars = { at: Date.now(), list: await kvGet(env, 'characters', []) };
  }
  return pollChars.list;
}

async function verifyCharacterAuth(body, env) {
  const characterId = (body && body.characterId || '').toString();
  const code        = (body && body.code        || '').toString();
  if (!characterId || !code) return { ok: false, error: 'characterId and code required' };
  const chars = await kvGet(env, 'characters', []);
  const me = chars.find(c => c.id === characterId);
  if (!me || me.code !== code) return { ok: false, error: 'invalid character or code' };
  return { ok: true, character: me };
}

// ═══════════════════════════════════════════════════════════════════════
// BEGIN initiative-notes.js (inlined — keep in sync with /initiative-notes.js)
// Any change to MAX_NOTE_LENGTH, MAX_NOTES_PER_CHARACTER, filterInitiativeState,
// mergeDMWritePreservingNotes, validateNote, canDeleteNote, ownsCombatant, or
// validateAction MUST be mirrored
// in both files. Tests at /tests/initiative-notes.test.html cover the source.
// ═══════════════════════════════════════════════════════════════════════
const INITIATIVE_NOTES = (function () {
  const MAX_NOTE_LENGTH = 500;
  const MAX_NOTES_PER_CHARACTER = 50;
  const VISIBILITIES = ['private', 'party'];

  function filterInitiativeState(state, viewer) {
    if (!state || typeof state !== 'object') return { combatants: [] };
    const isDM = !!(viewer && viewer.role === 'dm');
    const myId = (viewer && viewer.role === 'player' && viewer.characterId) || null;
    const combatants = Array.isArray(state.combatants) ? state.combatants : [];
    const filtered = [];
    for (const c of combatants) {
      if (!c) continue;
      if (!isDM && c.hidden) continue;
      // Before the fight starts, players see who they are, not what is waiting.
      if (!isDM && state.mode === 'lobby' && c.type !== 'pc') continue;
      const clone = Object.assign({}, c);
      if (!isDM) delete clone.notes;
      const allNotes = Array.isArray(c.playerNotes) ? c.playerNotes : [];
      if (isDM) {
        clone.playerNotes = allNotes.slice();
      } else {
        clone.playerNotes = allNotes.filter(n => {
          if (!n) return false;
          if (n.visibility === 'party') return true;
          if (myId && n.authorCharId === myId) return true;
          return false;
        });
      }
      filtered.push(clone);
    }
    const out = Object.assign({}, state);
    out.combatants = filtered;
    if (!isDM) {
      // Encounter linkage — DM-only. Defense-in-depth: the DM tracker should already
      // omit these from player-facing POSTs, but enforce here regardless.
      delete out.encounterId;
      delete out.encounterStagedAt;
    }
    return out;
  }

  function mergeDMWritePreservingNotes(prev, incoming) {
    const prevCombatants = (prev && Array.isArray(prev.combatants)) ? prev.combatants : [];
    const prevNotesById = new Map();
    for (const c of prevCombatants) {
      if (c && c.id) prevNotesById.set(c.id, Array.isArray(c.playerNotes) ? c.playerNotes.slice() : []);
    }
    const incCombatants = (incoming && Array.isArray(incoming.combatants)) ? incoming.combatants : [];
    const mergedCombatants = incCombatants.map(c => {
      if (!c) return c;
      const clone = Object.assign({}, c);
      clone.playerNotes = prevNotesById.has(c.id) ? prevNotesById.get(c.id) : [];
      return clone;
    });
    const out = Object.assign({}, incoming || {});
    out.combatants = mergedCombatants;
    return out;
  }

  function validateNote(input) {
    if (!input || typeof input !== 'object') {
      return { ok: false, error: 'note must be an object' };
    }
    const body = typeof input.body === 'string' ? input.body : '';
    const trimmed = body.trim();
    if (!trimmed) return { ok: false, error: 'body is required' };
    if (body.length > MAX_NOTE_LENGTH) {
      return { ok: false, error: 'body too long (max ' + MAX_NOTE_LENGTH + ' chars)' };
    }
    if (!VISIBILITIES.includes(input.visibility)) {
      return { ok: false, error: 'visibility must be private or party' };
    }
    return { ok: true };
  }

  function canDeleteNote(note, viewer) {
    if (!note || !viewer) return false;
    if (viewer.role === 'dm') return true;
    if (viewer.role === 'player' && viewer.characterId
        && note.authorCharId === viewer.characterId) return true;
    return false;
  }

  // ─── Player combat actions ─────────────────────────────────────────
  // A player's phone never edits the fight. It queues an action (worker key
  // initiative_inbox:<characterId>) that the DM's War Table applies.
  // state.allow = { init, hp, turn } is the DM's say over what is accepted.
  function ownsCombatant(c, character) {
    if (!c || c.hidden || c.type !== 'pc' || !character) return false;
    if (c.characterId) return c.characterId === character.id;
    const norm = x => String(x || '').trim().toLowerCase();
    return !!norm(c.name) && norm(c.name) === norm(character.name);
  }
  // Returns { ok:true, action } or { ok:false, error }. Pure.
  function validateAction(state, character, input) {
    const no = error => ({ ok: false, error });
    const s = state || {}, allow = s.allow || {}, i = input || {};
    const visible = (Array.isArray(s.combatants) ? s.combatants : []).filter(c => c && !c.hidden);
    const c = visible.find(x => ownsCombatant(x, character));
    if (!c) return no('your character is not in this fight');
    const whole = (min, max) => Number.isInteger(i.value) && i.value >= min && i.value <= max;
    const action = { kind: i.kind, combatantId: String(c.id), fight: s.fight || null };
    if (i.kind === 'init') {
      if (s.mode !== 'lobby' || !allow.init) return no('the DM is not taking initiative right now');
      if (!whole(-10, 60)) return no('enter your initiative total');
      action.value = i.value;
    } else if (i.kind === 'dmg' || i.kind === 'heal' || i.kind === 'temp') {
      if (s.mode !== 'combat' || !allow.hp) return no('the DM is tracking HP');
      if (!whole(i.kind === 'temp' ? 0 : 1, 999)) return no('enter a whole number');
      action.value = i.value;
    } else if (i.kind === 'save') {
      if (s.mode !== 'combat' || !allow.hp) return no('the DM is tracking death saves');
      if (c.hp !== 0) return no('you are not at 0 HP');
      if (!whole(1, 20)) return no('enter the number on the d20');
      action.value = i.value;
    } else if (i.kind === 'ready' || i.kind === 'end') {
      if (s.mode !== 'combat' || !allow.turn) return no('the DM is running the turns');
      if (i.kind === 'ready') action.value = !!i.value;
      else {
        if (visible[s.activeIndex] !== c) return no('it is not your turn');
        action.turn = s.round + ':' + c.id;   // so a late tap can't end someone else's
      }
    } else return no('unknown action');
    return { ok: true, action };
  }

  return {
    MAX_NOTE_LENGTH, MAX_NOTES_PER_CHARACTER, VISIBILITIES,
    filterInitiativeState, mergeDMWritePreservingNotes, validateNote, canDeleteNote,
    ownsCombatant, validateAction,
  };
})();
// END initiative-notes.js (inlined)

// ═══════════════════════════════════════════════════════════════════════
// Player content (character sheets, homebrew rules, player notes,
// whisper read-state) — caps + filter helpers.
//   KV keys:
//     character_sheets — ARRAY, one record per character, id === characterId
//     rules            — ARRAY of {id,title,body,order,visibleTo,updatedAt}
//     player_notes     — MAP { [characterId]: [note...] } (worker-managed;
//                        NEVER in DM_WRITE_TYPES — players own this data)
//     journal_reads    — MAP { [characterId]: [journalId...] } (ditto)
// ═══════════════════════════════════════════════════════════════════════
const PLAYER_CONTENT = {
  NOTE_BODY_MAX: 2000,
  NOTE_TITLE_MAX: 120,
  NOTES_PER_CHARACTER: 200,
  NOTE_ENTITY_TYPES: ['general', 'npc', 'location', 'chronicle'],
  SHEET_MAX_FIELDS: 40,
  SHEET_LABEL_MAX: 80,
  SHEET_FIELD_MAX: 2000,
  SHEET_BODY_MAX: 8000,
  READS_MAX: 1000,
};

// Rules visible to a character: visibleTo empty/missing = everyone.
// Strips visibleTo/updatedAt from the player payload; sorts by order.
function rulesForCharacter(rules, characterId) {
  return (Array.isArray(rules) ? rules : [])
    .filter(r => r && (!Array.isArray(r.visibleTo) || r.visibleTo.length === 0 || r.visibleTo.includes(characterId)))
    .sort((a, b) => (a.order || 0) - (b.order || 0))
    .map(r => ({ id: r.id, title: r.title || '', body: r.body || '', order: r.order || 0 }));
}

// A character's own sheet with dmOnly sections stripped. Null if none exists.
function sheetForCharacter(sheets, characterId) {
  const s = (Array.isArray(sheets) ? sheets : []).find(x => x && String(x.id) === String(characterId));
  if (!s) return null;
  return {
    id: s.id,
    characterId,
    updatedAt: s.updatedAt || null,
    sections: (Array.isArray(s.sections) ? s.sections : [])
      .filter(sec => sec && !sec.dmOnly)
      .map(sec => ({
        id: sec.id,
        heading: sec.heading || '',
        fields: Array.isArray(sec.fields) ? sec.fields : [],
        body: sec.body || '',
        playerEditable: sec.playerEditable === true,
      })),
  };
}

// Overlay persisted per-player read-state onto served journals.
// DM-authored unread:false stays read; everything else is unread until
// the player marks it via journals_read.
function journalsWithReadState(journals, readIds) {
  const reads = new Set(readIds || []);
  return (journals || []).map(j => ({ ...j, unread: (j.unread !== false) && !reads.has(j.id) }));
}

function sanitizeCharacters(chars) {
  return (chars || []).map(c => ({ id: c.id, name: c.name, player: c.player || '' }));
}

// Return timeline entries visible to a given audience.
//   characterId === null  → anonymous (public, ungated, non-planned only)
//   characterId === 'id'  → that character (public + entries with them in visibleTo, non-planned)
// Always strips dmNotes from the result.
function timelineForCharacter(entries, characterId) {
  if (!Array.isArray(entries)) return [];
  return entries
    .filter(e => e && e.kind !== 'planned')
    .filter(e => {
      if (!Array.isArray(e.visibleTo) || e.visibleTo.length === 0) return true;
      if (!characterId) return false;
      return e.visibleTo.includes(characterId);
    })
    .map(e => {
      // prep = the DM's session plan; frontmatterExtras = raw vault fields.
      const { dmNotes, prep, frontmatterExtras, visibleTo, ...rest } = e;
      // Combats carry a DM-only `dmDetail` (full HP tables + combat notes).
      // Strip it; keep the player-safe summary fields and the loot table.
      if (Array.isArray(rest.combats)) {
        rest.combats = rest.combats.map(c => { const { dmDetail, ...cr } = c; return cr; });
      }
      return rest;
    });
}

// Return the NPCs a given character knows about, with DM-only fields stripped.
// characterId === null means anonymous — never returns NPCs (visibility is opt-in only).
function npcsForCharacter(allNpcs, characterId) {
  if (!Array.isArray(allNpcs) || !characterId) return [];
  return allNpcs
    .filter(n => Array.isArray(n.knownTo) && n.knownTo.includes(characterId))
    .map(n => ({
      id: n.id,
      name: n.name,
      role: n.role || '',
      description: n.description || '',
      portrait: n.portrait || '',
      currentLocationId: n.currentLocationId || null,
      currentActivity: n.currentActivity || '',
      status: n.status || 'alive',
      notes: n.notes || '',
      tags: Array.isArray(n.tags) ? n.tags : [],
      // History stripped of any "dmOnly" entries
      history: (n.history || []).filter(h => !h.dmOnly).map(h => ({
        id: h.id, locationId: h.locationId || null,
        activity: h.activity || '', date: h.date || '',
        note: h.note || ''
      }))
      // dmNotes deliberately omitted
    }));
}

function filterForCharacter(mapData, characterId) {
  if (!mapData || typeof mapData !== 'object') return mapData;
  const out = { ...mapData };
  const visibleTo = entry => {
    if (entry && entry.visible === false) return false;   // DM's "hidden" switch
    if (!entry || !Array.isArray(entry.visibleTo) || entry.visibleTo.length === 0) return true;
    return entry.visibleTo.includes(characterId);
  };
  // Strip DM-only fields from a sub-map pin / zone before serving to a player.
  // dmNotes never leaves the worker for player_view.
  const sanitizeSubPin = p => { const { dmNotes, ...rest } = p; return rest; };

  out.locations = (mapData.locations || []).filter(visibleTo).map(loc => {
    const npcs   = (loc.npcs   || []).filter(visibleTo);
    const quests = (loc.quests || []).filter(visibleTo);
    let subMap = loc.subMap || null;
    if (subMap && typeof subMap === 'object') {
      const pins  = Array.isArray(subMap.locations) ? subMap.locations.filter(visibleTo).map(sanitizeSubPin)
                  : Array.isArray(subMap.pins)      ? subMap.pins.filter(visibleTo).map(sanitizeSubPin)
                  : [];
      const zones = Array.isArray(subMap.zones)     ? subMap.zones.filter(visibleTo) : [];
      subMap = { ...subMap, locations: pins, zones };
    }
    // dmNotes never leaves the worker for any non-DM caller.
    const { dmNotes, ...locRest } = loc;
    return { ...locRest, npcs, quests, subMap };
  });
  out.zones = (mapData.zones || []).filter(visibleTo);
  return out;
}

// ── Potion brewing resolution ──────────────────────────────────
// Obojima (homebrew) brewing. 3 unique ingredients → sum each attribute;
// the highest total picks the list (combat|utility|whimsy) and IS the potion
// number (1-60). Rarity comes from the number band; DC from rarity. Outcome
// depends on the margin (rollTotal - DC):
//   +10 or more  → 'choose'   (player may pick any potion at the slot)
//   0..+9        → 'success'  (the intended/official potion)
//   -1..-5       → 'wrong'    (a random potion from the slot)
//   -6..-9       → 'sludge'   (nothing brewed; ingredients still consumed)
//   -10 or worse → 'negative' (a random negative potion)
// Potions never leave the worker except as the resolved result (snoop-safe).
// Drop the Apothecary's "DM notes (private)" before a record reaches a player.
function noDmNotes(o) {
  if (!o) return o;
  const { dmNotes, ...rest } = o;
  return rest;
}
function brewBand(number) {
  return number <= 30 ? 'common' : number <= 50 ? 'uncommon' : 'rare';
}
function brewResolve(ingredients, potions, negatives, ids, rollTotal, chosenCategory, intendedPotionId) {
  if (!Array.isArray(ids) || ids.length !== 3) return { error: 'Select exactly three ingredients.' };
  if (new Set(ids).size !== 3) return { error: 'The three ingredients must be unique.' };
  const byId = Object.fromEntries((ingredients || []).map(i => [i.id, i]));
  const chosen = ids.map(id => byId[id]);
  if (chosen.some(i => !i)) return { error: 'One or more ingredients are unknown.' };

  const sums = {
    combat:  chosen.reduce((s, i) => s + (+i.combat  || 0), 0),
    utility: chosen.reduce((s, i) => s + (+i.utility || 0), 0),
    whimsy:  chosen.reduce((s, i) => s + (+i.whimsy  || 0), 0),
  };
  const peak = Math.max(sums.combat, sums.utility, sums.whimsy);
  const winners = ['combat', 'utility', 'whimsy'].filter(c => sums[c] === peak);
  let category = winners[0];
  if (winners.length > 1 && winners.includes(chosenCategory)) category = chosenCategory;

  const number = sums[category];
  const rarity = brewBand(number);
  const DC  = rarity === 'common' ? 10 : rarity === 'uncommon' ? 15 : 20;
  const muk = rarity === 'common' ? 15 : rarity === 'uncommon' ? 75 : 300;
  const margin = (rollTotal | 0) - DC;
  const slot = { category, number, rarity, DC, muk, sums, winners, tie: winners.length > 1, margin, rollTotal: rollTotal | 0 };

  const slotPotions = (potions || []).filter(p => p.category === category && p.number === number);
  const official = slotPotions.find(p => p.official) || slotPotions[0] || null;
  const pick = arr => (arr && arr.length) ? arr[Math.floor(Math.random() * arr.length)] : null;
  const normAff = s => (s || '').toString().trim().toLowerCase();

  // Tally elemental affinities present in the 3 ingredients. Used to select a
  // variant within the slot on a clean success.
  const affTally = {};
  chosen.forEach(i => { const a = normAff(i.affinity); if (a) affTally[a] = (affTally[a] || 0) + 1; });
  const active = Object.keys(affTally);
  slot.affinity = { tally: affTally, active };

  let outcome, potion = null, options = null, chooseReason = null;
  if (margin >= 10) {
    outcome = 'choose'; options = slotPotions; chooseReason = 'mastery';
  } else if (margin >= 0) {
    outcome = 'success';
    if (active.length === 0) {
      // No affinity in ingredients → random version (random among slot variants).
      potion = pick(slotPotions) || official;
    } else if (active.length === 1) {
      // One affinity in ingredients → the slot variant with that affinity, else official.
      const aff = active[0];
      const matching = slotPotions.filter(p => normAff(p.affinity) === aff);
      if (matching.length === 0) {
        potion = (intendedPotionId && slotPotions.find(p => p.id === intendedPotionId)) || official;
      } else {
        potion = matching.find(p => p.official) || matching[0];
      }
    } else {
      // 2+ different affinities → player picks among the matching variants.
      const matchingAny = slotPotions.filter(p => { const a = normAff(p.affinity); return a && active.indexOf(a) >= 0; });
      if (matchingAny.length === 0) {
        potion = (intendedPotionId && slotPotions.find(p => p.id === intendedPotionId)) || official;
      } else if (matchingAny.length === 1) {
        potion = matchingAny[0];
      } else {
        outcome = 'choose'; options = matchingAny; chooseReason = 'affinity'; potion = null;
      }
    }
  } else if (margin >= -5) {
    outcome = 'wrong'; potion = pick(slotPotions);
  } else if (margin >= -9) {
    outcome = 'sludge';
  } else {
    outcome = 'negative'; potion = pick(negatives);
  }

  // A slot with no authored potion can't yield one — degrade to sludge.
  if ((outcome === 'success' || outcome === 'wrong') && !potion) { outcome = 'sludge'; }
  if (outcome === 'choose' && (!options || options.length === 0)) { outcome = 'sludge'; options = null; chooseReason = null; }

  return { slot, outcome, potion: noDmNotes(potion), options: options && options.map(noDmNotes), chooseReason };
}

// ── Per-character recipe book ──────────────────────────────────
// A recipe is a 3-ingredient combo + the potion it produced, stored per
// character under the `potion_recipes` KV key: { [characterId]: [recipe...] }.
// Deduped by (sorted ingredient ids + potion id), so a combo that can make
// more than one potion (via a masterful "choose") yields one entry per potion.
function recipeKey(ids, potionId) { return (ids || []).slice().sort().join('|') + '::' + potionId; }
function addRecipe(recipesMap, characterId, ingredientIds, potion, source) {
  if (!potion || !potion.id) return false;
  if (!Array.isArray(recipesMap[characterId])) recipesMap[characterId] = [];
  const key = recipeKey(ingredientIds, potion.id);
  if (recipesMap[characterId].some(r => recipeKey(r.ingredientIds, r.potionId) === key)) return false;
  recipesMap[characterId].push({
    id: 'rcp-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    ingredientIds: ingredientIds.slice(),
    category: potion.category, number: potion.number,
    potionId: potion.id, potionName: potion.name,
    source: source || 'brew', at: new Date().toISOString()
  });
  return true;
}
// Sum a combo's attributes (for validating a recipe combo → potion).
function attrSums(ingredients, ids) {
  const byId = Object.fromEntries((ingredients || []).map(i => [i.id, i]));
  const chosen = (ids || []).map(id => byId[id]);
  if (chosen.some(i => !i)) return null;
  return {
    combat:  chosen.reduce((s, i) => s + (+i.combat  || 0), 0),
    utility: chosen.reduce((s, i) => s + (+i.utility || 0), 0),
    whimsy:  chosen.reduce((s, i) => s + (+i.whimsy  || 0), 0),
  };
}

// ── Encounter payload validation ────────────────────────────────
// Mirror of encounter-schema.js#validateEncounter. Worker-side defense — the
// front-end already validates, but this is the authoritative gate. Keep these
// enum arrays and rules in sync with encounter-schema.js.
const ENC_STATUSES = ['draft','ready','scheduled','live','completed','archived'];
const ENC_LIGHTING = ['bright','dim','dark','varied'];
const ENC_SURPRISE = ['none','party','monsters','both'];
const ENC_NPC_ROLES = ['ally','enemy','hostage','witness'];
const ENC_LOC_KINDS = ['world','submap'];
const ENC_OUTCOMES = ['won','tpk','fled','skipped'];
const ENC_CAPS = { picks: 50, waves: 20, loot: 50, npcRoles: 30, waveRound: 50 };

function validateEncountersPayload(payload) {
  const errors = [];
  if (!Array.isArray(payload)) {
    errors.push({ field: '', message: 'payload must be an array' });
    return errors;
  }
  payload.forEach((e, i) => {
    if (!e || typeof e !== 'object') {
      errors.push({ field: `[${i}]`, message: 'must be an object' });
      return;
    }
    if (!ENC_STATUSES.includes(e.status)) {
      errors.push({ field: `[${i}].status`, message: `unknown status: ${e.status}` });
    }
    if (e.tactical) {
      if (!ENC_LIGHTING.includes(e.tactical.lighting)) {
        errors.push({ field: `[${i}].tactical.lighting`, message: `unknown lighting: ${e.tactical.lighting}` });
      }
      if (!ENC_SURPRISE.includes(e.tactical.surprise)) {
        errors.push({ field: `[${i}].tactical.surprise`, message: `unknown surprise: ${e.tactical.surprise}` });
      }
    }
    // keyed tracks valid pickKeys; stays empty when picks is missing/invalid,
    // so any wave pickKey reference is correctly flagged as orphan.
    const keyed = new Set();
    if (Array.isArray(e.picks)) {
      if (e.picks.length > ENC_CAPS.picks) {
        errors.push({ field: `[${i}].picks`, message: `too many picks (max ${ENC_CAPS.picks})` });
      }
      const seen = new Set();
      e.picks.forEach((p, pi) => {
        if (p && typeof p.pickKey === 'string' && p.pickKey) {
          if (seen.has(p.pickKey)) {
            errors.push({ field: `[${i}].picks`, message: `duplicate pickKey "${p.pickKey}" at index ${pi}` });
          }
          seen.add(p.pickKey);
          keyed.add(p.pickKey);
        }
      });
    }
    // Waves: cap + round + pickKey ref. Hoisted out of the picks guard so cap/round
    // fire even when picks is missing or malformed.
    if (e.tactical && Array.isArray(e.tactical.waves)) {
      if (e.tactical.waves.length > ENC_CAPS.waves) {
        errors.push({ field: `[${i}].tactical.waves`, message: `too many waves (max ${ENC_CAPS.waves})` });
      }
      e.tactical.waves.forEach((w, wi) => {
        if (!w || typeof w !== 'object') {
          errors.push({ field: `[${i}].tactical.waves[${wi}]`, message: 'must be an object' });
          return;
        }
        if (typeof w.round !== 'number' || w.round < 1 || w.round > ENC_CAPS.waveRound) {
          errors.push({ field: `[${i}].tactical.waves[${wi}].round`, message: `round must be 1..${ENC_CAPS.waveRound}` });
        }
        if (w.pickKey && !keyed.has(w.pickKey)) {
          errors.push({ field: `[${i}].tactical.waves[${wi}].pickKey`, message: `references missing pickKey "${w.pickKey}"` });
        }
      });
    }
    if (Array.isArray(e.loot) && e.loot.length > ENC_CAPS.loot) {
      errors.push({ field: `[${i}].loot`, message: `too many loot rows (max ${ENC_CAPS.loot})` });
    }
    if (Array.isArray(e.npcRoles)) {
      if (e.npcRoles.length > ENC_CAPS.npcRoles) {
        errors.push({ field: `[${i}].npcRoles`, message: `too many npc roles (max ${ENC_CAPS.npcRoles})` });
      }
      e.npcRoles.forEach((r, ri) => {
        if (!r || typeof r !== 'object') {
          errors.push({ field: `[${i}].npcRoles[${ri}]`, message: 'must be an object' });
          return;
        }
        if (!ENC_NPC_ROLES.includes(r.role)) {
          errors.push({ field: `[${i}].npcRoles[${ri}].role`, message: `unknown role: ${r.role}` });
        }
      });
    }
    if (e.locationRef != null) {
      if (typeof e.locationRef !== 'object') {
        errors.push({ field: `[${i}].locationRef`, message: 'must be null or an object' });
      } else {
        if (!ENC_LOC_KINDS.includes(e.locationRef.kind)) {
          errors.push({ field: `[${i}].locationRef.kind`, message: `unknown kind: ${e.locationRef.kind}` });
        }
        if (typeof e.locationRef.locationId !== 'string' || !e.locationRef.locationId) {
          errors.push({ field: `[${i}].locationRef.locationId`, message: 'required' });
        }
        if (e.locationRef.kind === 'submap' && (typeof e.locationRef.parentLocationId !== 'string' || !e.locationRef.parentLocationId)) {
          errors.push({ field: `[${i}].locationRef.parentLocationId`, message: 'required for kind=submap' });
        }
      }
    }
    if (e.lastOutcome != null && !ENC_OUTCOMES.includes(e.lastOutcome)) {
      errors.push({ field: `[${i}].lastOutcome`, message: `unknown outcome: ${e.lastOutcome}` });
    }
  });
  return errors;
}

// ═══════════════════════════════════════════════════════════════
export default {
  async fetch(request, env) {

    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });

    const url  = new URL(request.url);
    const type = url.searchParams.get('type');

    // ─────────────────────────────────────────────────────────────
    //  GET
    // ─────────────────────────────────────────────────────────────
    if (request.method === 'GET') {

      // DM-only raw map dump — gated
      if (type === 'map_data_dm') {
        const auth = await verifyDMAuth(request, env);
        if (!auth.ok) return json({ error: 'DM auth required' }, 401);
        const value = await kvGet(env, type, {});
        return json(value);
      }

      // Initiative state — filtered per viewer (see initiative-notes.js).
      //   DM creds (X-DM-* headers)            → full unfiltered state
      //   Player creds (?characterId=…&code=…) → hidden combatants dropped,
      //                                          DM `notes` string stripped,
      //                                          playerNotes = own private + party
      //   No creds                             → same as player, but party-only notes
      if (type === 'initiative_state') {
        const value = await kvGet(env, type, {});
        // Try DM first
        // Skipped when no DM headers were sent: players poll this every few
        // seconds and each check costs KV reads.
        const claimsDM = request.headers.get('X-DM-User') || request.headers.get('X-DM-Token');
        const dmAuth = claimsDM ? await verifyDMAuth(request, env) : { ok: false };
        if (dmAuth.ok) {
          const out = INITIATIVE_NOTES.filterInitiativeState(value, { role: 'dm' });
          // What players have sent from their phones (see initiative_action).
          // One key per player, so two people tapping at once can't collide.
          const pcs = (Array.isArray(value.combatants) ? value.combatants : []).filter(c => c && c.type === 'pc' && !c.hidden);
          if (pcs.length && value.fight) {
            const chars = await charactersForPoll(env);
            const owners = chars.filter(ch => pcs.some(c => INITIATIVE_NOTES.ownsCombatant(c, ch)));
            out.playerActions = await Promise.all(owners.map(async ch => ({
              characterId: ch.id,
              actions: (await kvGet(env, 'initiative_inbox:' + ch.id, [])).filter(a => a.fight === value.fight),
            })));
          }
          return json(out);
        }
        // Try player query creds (?characterId=…&code=…)
        const qCharacterId = url.searchParams.get('characterId') || '';
        const qCode        = url.searchParams.get('code') || '';
        if (qCharacterId || qCode) {
          if (!qCharacterId || !qCode) return json({ error: 'characterId and code required' }, 400);
          const match = c => c.id === qCharacterId && c.code === qCode;
          const me = (await charactersForPoll(env)).find(match) || (await charactersForPoll(env, true)).find(match);
          if (!me) return json({ error: 'invalid character or code' }, 401);
          return json(INITIATIVE_NOTES.filterInitiativeState(value, {
            role: 'player', characterId: me.id
          }));
        }
        // Anonymous
        return json(INITIATIVE_NOTES.filterInitiativeState(value, null));
      }

      // Anonymous map view — server-side filter strips visibleTo-gated items
      if (type === 'map_data') {
        const value = await kvGet(env, type, {});
        const anonymized = filterForCharacter(value, null);
        return json(anonymized);
      }

      // Public sanitized character list (login dropdown)
      if (type === 'character_list') {
        const chars = await kvGet(env, 'characters', []);
        return json(sanitizeCharacters(chars));
      }

      // DM-only: full character list (with codes)
      if (type === 'characters') {
        const auth = await verifyDMAuth(request, env);
        if (!auth.ok) return json({ error: 'DM auth required' }, 401);
        return json(await kvGet(env, 'characters', []));
      }

      // DM-only: all journals
      if (type === 'journals') {
        const auth = await verifyDMAuth(request, env);
        if (!auth.ok) return json({ error: 'DM auth required' }, 401);
        return json(await kvGet(env, 'journals', []));
      }

      // DM-only: all NPCs (full data including dmNotes + everyone's knownTo)
      if (type === 'npcs') {
        const auth = await verifyDMAuth(request, env);
        if (!auth.ok) return json({ error: 'DM auth required' }, 401);
        return json(await kvGet(env, 'npcs', []));
      }

      // Anonymous-safe campaign timeline (public, non-planned, dmNotes stripped).
      if (type === 'timeline') {
        const entries = await kvGet(env, 'timeline', []);
        return json(timelineForCharacter(entries, null));
      }

      // Per-character timeline view (public + their gated, non-planned, dmNotes stripped).
      if (type === 'timeline_view') {
        const characterId = url.searchParams.get('characterId') || '';
        const code        = url.searchParams.get('code') || '';
        if (!characterId || !code) return json({ error: 'characterId and code required' }, 400);
        const chars = await kvGet(env, 'characters', []);
        const me = chars.find(c => c.id === characterId);
        if (!me || me.code !== code) return json({ error: 'invalid character or code' }, 401);
        const entries = await kvGet(env, 'timeline', []);
        return json(timelineForCharacter(entries, characterId));
      }

      // DM-only: full timeline (includes planned entries + dmNotes).
      if (type === 'timeline_dm') {
        const auth = await verifyDMAuth(request, env);
        if (!auth.ok) return json({ error: 'DM auth required' }, 401);
        return json(await kvGet(env, 'timeline', []));
      }

      // DM-only: combat drafts (auto-saved in-progress and pending-export combats).
      // Always DM-only — never returned to players. Drafts contain dmDetail HP logs.
      if (type === 'combat_drafts') {
        const auth = await verifyDMAuth(request, env);
        if (!auth.ok) return json({ error: 'DM auth required' }, 401);
        return json(await kvGet(env, 'combat_drafts', []));
      }

      // Player NPC roster — only NPCs the character has been marked as knowing,
      // with DM-only fields stripped server-side.
      if (type === 'npc_roster') {
        const characterId = url.searchParams.get('characterId') || '';
        const code        = url.searchParams.get('code') || '';
        if (!characterId || !code) return json({ error: 'characterId and code required' }, 400);
        const chars = await kvGet(env, 'characters', []);
        const me = chars.find(c => c.id === characterId);
        if (!me || me.code !== code) return json({ error: 'invalid character or code' }, 401);
        const all = await kvGet(env, 'npcs', []);
        return json(npcsForCharacter(all, characterId));
      }

      // Whether the DM account has been configured (used by homepage to decide
      // between setup and login flows).
      if (type === 'dm_status') {
        const acct = await kvGet(env, 'dm_account', null);
        return json({ configured: !!acct, hasMasterToken: !!env.DM_TOKEN });
      }

      // Player view — server-side filtered map for a specific character + their journals
      if (type === 'player_view') {
        const characterId = url.searchParams.get('characterId') || '';
        const code        = url.searchParams.get('code') || '';
        if (!characterId || !code) return json({ error: 'characterId and code required' }, 400);

        const chars = await kvGet(env, 'characters', []);
        const me = chars.find(c => c.id === characterId);
        if (!me || me.code !== code) return json({ error: 'invalid character or code' }, 401);

        const playerMap = await kvGet(env, 'map_data', null);
        const dmMap     = await kvGet(env, 'map_data_dm', null);
        const baseMap   = playerMap || dmMap || {};
        const filteredMap = filterForCharacter(baseMap, characterId);

        const allJournals = await kvGet(env, 'journals', []);
        const readsAll    = await kvGet(env, 'journal_reads', {}) || {};
        const myJournals  = journalsWithReadState(
          allJournals.filter(j => j.characterId === characterId),
          readsAll[characterId]
        );

        const allNpcs   = await kvGet(env, 'npcs', []);
        const knownNpcs = npcsForCharacter(allNpcs, characterId);

        return json({
          character: { id: me.id, name: me.name, player: me.player || '' },
          map: filteredMap,
          journals: myJournals,
          npcs: knownNpcs
        });
      }

      // Player brewing data — full ingredient catalogue + this character's
      // ingredient inventory. Potions/negatives are deliberately NOT included
      // (they only ever surface as a resolved brew result).
      if (type === 'brew_player') {
        const characterId = url.searchParams.get('characterId') || '';
        const code        = url.searchParams.get('code') || '';
        if (!characterId || !code) return json({ error: 'characterId and code required' }, 400);
        const chars = await kvGet(env, 'characters', []);
        const me = chars.find(c => c.id === characterId);
        if (!me || me.code !== code) return json({ error: 'invalid character or code' }, 401);
        const ingredients = await kvGet(env, 'potion_ingredients', []);
        const invAll = await kvGet(env, 'potion_inventories', {}) || {};
        const recAll = await kvGet(env, 'potion_recipes', {}) || {};
        return json({
          character: { id: me.id, name: me.name, player: me.player || '' },
          ingredients: ingredients.map(noDmNotes),
          inventory: Array.isArray(invAll[characterId]) ? invAll[characterId] : [],
          recipes: Array.isArray(recAll[characterId]) ? recAll[characterId] : []
        });
      }

      // ── Player hub aggregate ("The Hearth") ─────────────────────────
      // One credential check, one round trip, every slice reuses an
      // existing audited filter helper. Granular refresh endpoints below.
      if (type === 'home_view') {
        const characterId = url.searchParams.get('characterId') || '';
        const code        = url.searchParams.get('code') || '';
        if (!characterId || !code) return json({ error: 'characterId and code required' }, 400);
        const chars = await kvGet(env, 'characters', []);
        const me = chars.find(c => c.id === characterId);
        if (!me || me.code !== code) return json({ error: 'invalid character or code' }, 401);

        const [playerMap, dmMap, allJournals, readsAll, allNpcs, allTimeline,
               ingredients, invAll, recAll, notesAll, rules, sheets] = await Promise.all([
          kvGet(env, 'map_data', null),
          kvGet(env, 'map_data_dm', null),
          kvGet(env, 'journals', []),
          kvGet(env, 'journal_reads', {}),
          kvGet(env, 'npcs', []),
          kvGet(env, 'timeline', []),
          kvGet(env, 'potion_ingredients', []),
          kvGet(env, 'potion_inventories', {}),
          kvGet(env, 'potion_recipes', {}),
          kvGet(env, 'player_notes', {}),
          kvGet(env, 'rules', []),
          kvGet(env, 'character_sheets', []),
        ]);

        return json({
          character: { id: me.id, name: me.name, player: me.player || '' },
          map: filterForCharacter(playerMap || dmMap || {}, characterId),
          journals: journalsWithReadState(
            allJournals.filter(j => j.characterId === characterId),
            (readsAll || {})[characterId]
          ),
          npcs: npcsForCharacter(allNpcs, characterId),
          timeline: timelineForCharacter(allTimeline, characterId),
          brew: {
            ingredients: ingredients.map(noDmNotes),
            inventory: Array.isArray((invAll || {})[characterId]) ? invAll[characterId] : [],
            recipes: Array.isArray((recAll || {})[characterId]) ? recAll[characterId] : [],
          },
          notes: Array.isArray((notesAll || {})[characterId]) ? notesAll[characterId] : [],
          rules: rulesForCharacter(rules, characterId),
          sheet: sheetForCharacter(sheets, characterId),
        });
      }

      // Granular player reads (same creds; used for post-write refreshes)
      if (type === 'rules_view' || type === 'sheet_view' || type === 'player_notes') {
        const characterId = url.searchParams.get('characterId') || '';
        const code        = url.searchParams.get('code') || '';
        if (!characterId || !code) return json({ error: 'characterId and code required' }, 400);
        const chars = await kvGet(env, 'characters', []);
        const me = chars.find(c => c.id === characterId);
        if (!me || me.code !== code) return json({ error: 'invalid character or code' }, 401);
        if (type === 'rules_view') {
          return json(rulesForCharacter(await kvGet(env, 'rules', []), characterId));
        }
        if (type === 'sheet_view') {
          return json(sheetForCharacter(await kvGet(env, 'character_sheets', []), characterId));
        }
        const notesAll = await kvGet(env, 'player_notes', {}) || {};
        return json(Array.isArray(notesAll[characterId]) ? notesAll[characterId] : []);
      }

      // DM-only: raw player-content stores
      if (type === 'character_sheets') {
        const auth = await verifyDMAuth(request, env);
        if (!auth.ok) return json({ error: 'DM auth required' }, 401);
        return json(await kvGet(env, 'character_sheets', []));
      }
      if (type === 'rules') {
        const auth = await verifyDMAuth(request, env);
        if (!auth.ok) return json({ error: 'DM auth required' }, 401);
        return json(await kvGet(env, 'rules', []));
      }
      if (type === 'player_notes_dm') {
        const auth = await verifyDMAuth(request, env);
        if (!auth.ok) return json({ error: 'DM auth required' }, 401);
        return json(await kvGet(env, 'player_notes', {}));
      }

      // DM-only: full bestiary (monsters scraped + normalized from source books).
      // Copyrighted content — never served to players. The list-shape ({monsters,...})
      // is whatever the DM imported; consumers should tolerate either an envelope
      // or a bare array.
      if (type === 'bestiary') {
        const auth = await verifyDMAuth(request, env);
        if (!auth.ok) return json({ error: 'DM auth required' }, 401);
        return json(await kvGet(env, 'bestiary', { monsters: [] }));
      }

      // DM-only: custom (homebrew) monsters authored in the Menagerie editor.
      // Stored separately from the imported `bestiary` so a re-import of source
      // book content never touches the DM's homebrew. Always returns a bare
      // array — the editor concatenates it onto the imported bestiary.
      if (type === 'bestiary_custom') {
        const auth = await verifyDMAuth(request, env);
        if (!auth.ok) return json({ error: 'DM auth required' }, 401);
        return json(await kvGet(env, 'bestiary_custom', []));
      }

      // DM-only: saved encounter presets — bundles of bestiary picks (name,
      // qty, per-pick options) the DM can reload into the War Table picker.
      // Bare array. Entries carry denormalized totals so the picker list view
      // doesn't have to re-look-up the bestiary just to render the catalogue.
      if (type === 'encounters') {
        const auth = await verifyDMAuth(request, env);
        if (!auth.ok) return json({ error: 'DM auth required' }, 401);
        const arr = await kvGet(env, 'encounters', []);
        // Stamp schemaVersion: 1 on records missing it so the front-end can branch cleanly.
        const stamped = Array.isArray(arr) ? arr.map(r =>
          (r && typeof r === 'object' && r.schemaVersion == null)
            ? { ...r, schemaVersion: 1 }
            : r
        ) : [];
        return json(stamped);
      }

      // DM-only: normalized feature library used by the Menagerie's
      // monster generator. Produced by `scripts/extract_features.py` —
      // a flat, tier-stratified, donor-agnostic catalog of every
      // trait/action/bonus/reaction/legendary action extracted from the
      // imported bestiary. Schema is `{schemaVersion, features: [...]}`.
      if (type === 'feature_library') {
        const auth = await verifyDMAuth(request, env);
        if (!auth.ok) return json({ error: 'DM auth required' }, 401);
        return json(await kvGet(env, 'feature_library', { schemaVersion: 0, features: [] }));
      }

      // DM-only: everything the apothecary editor needs in one shot.
      if (type === 'potion_data_dm') {
        const auth = await verifyDMAuth(request, env);
        if (!auth.ok) return json({ error: 'DM auth required' }, 401);
        return json({
          ingredients: await kvGet(env, 'potion_ingredients', []),
          potions:     await kvGet(env, 'potions', []),
          negatives:   await kvGet(env, 'negative_potions', []),
          inventories: await kvGet(env, 'potion_inventories', {}) || {},
          recipes:     await kvGet(env, 'potion_recipes', {}) || {},
          library:     await kvGet(env, 'potion_library', []),
          characters:  sanitizeCharacters(await kvGet(env, 'characters', []))
        });
      }

      return text('Not found', 404);
    }

    // ─────────────────────────────────────────────────────────────
    //  POST
    // ─────────────────────────────────────────────────────────────
    if (request.method !== 'POST') return text('Method not allowed', 405);

    let body;
    try { body = await request.json(); }
    catch { return text('Invalid JSON', 400); }

    // ── DM account setup ──────────────────────────────────────
    // Allowed in two scenarios:
    //   1. No account exists yet — anyone with knowledge of the URL can claim it,
    //      so wrap this in DM_TOKEN gate if you set DM_TOKEN. Without DM_TOKEN
    //      the first POST wins (intentional — used for fresh installs).
    //   2. An account exists and the caller provides X-DM-Token (master) or
    //      valid X-DM-User/Pass — they're resetting the password.
    if (body?.type === 'dm_setup') {
      const username = (body.username || '').toString().trim();
      const password = (body.password || '').toString();
      if (!username || username.length < 2) return json({ ok:false, error: 'Username must be at least 2 characters.' }, 400);
      if (!password || password.length < 6) return json({ ok:false, error: 'Password must be at least 6 characters.' }, 400);

      const existing = await kvGet(env, 'dm_account', null);
      if (existing) {
        const auth = await verifyDMAuth(request, env);
        if (!auth.ok || auth.via === 'legacy') return json({ ok:false, error: 'DM account already configured. Provide the current DM token or password to reset it.' }, 401);
      } else if (env.DM_TOKEN) {
        // Account doesn't exist but DM_TOKEN is set — require it to bootstrap
        const t = request.headers.get('X-DM-Token') || '';
        if (!t || !constantTimeEq(t, env.DM_TOKEN)) {
          return json({ ok:false, error: 'DM_TOKEN required for first-time setup.' }, 401);
        }
      }
      const salt = randomSalt();
      const hash = await hashPassword(password, salt);
      await kvPut(env, 'dm_account', { username, salt, hash, createdAt: new Date().toISOString() });
      return json({ ok: true });
    }

    // ── DM login (validate only) ──────────────────────────────
    if (body?.type === 'dm_login') {
      const u = (body.username || '').toString();
      const p = (body.password || '').toString();
      const acct = await kvGet(env, 'dm_account', null);
      if (!acct) return json({ ok:false, error: 'DM account not set up yet.' }, 400);
      if (acct.username !== u) return json({ ok:false, error: 'Invalid credentials.' }, 401);
      const hash = await hashPassword(p, acct.salt);
      if (!constantTimeEq(hash, acct.hash)) return json({ ok:false, error: 'Invalid credentials.' }, 401);
      return json({ ok: true, username: acct.username });
    }

    // ── Player login challenge (no DM auth needed) ────────────
    if (body?.type === 'character_login') {
      const characterId = (body.characterId || '').toString();
      const code        = (body.code || '').toString();
      if (!characterId || !code) return json({ ok: false, error: 'characterId and code required' }, 400);
      const chars = await kvGet(env, 'characters', []);
      const me = chars.find(c => c.id === characterId);
      if (!me || me.code !== code) return json({ ok: false, error: 'invalid character or code' }, 401);
      return json({ ok: true, character: { id: me.id, name: me.name, player: me.player || '' } });
    }

    // ── Add a note on a combatant (player-only authoring) ──────────
    // Auth: body.characterId + body.code.
    // Worker re-resolves authorName from the looked-up character to prevent
    // spoofing. Per-character cap of MAX_NOTES_PER_CHARACTER per encounter.
    // Body length capped at MAX_NOTE_LENGTH chars.
    if (body?.type === 'initiative_note') {
      const auth = await verifyCharacterAuth(body, env);
      if (!auth.ok) return json({ error: auth.error }, 401);

      const combatantId = (body.combatantId || '').toString();
      if (!combatantId) return json({ error: 'combatantId required' }, 400);

      const v = INITIATIVE_NOTES.validateNote({ body: body.body, visibility: body.visibility });
      if (!v.ok) return json({ error: v.error }, 400);

      const state = await kvGet(env, 'initiative_state', { combatants: [] });
      const combatants = Array.isArray(state.combatants) ? state.combatants : [];
      // Combatant ids are numbers in KV (DM tracker uid is ++_id) but the
      // incoming combatantId is coerced to a string above. Stringify the
      // KV-side id for the comparison so 4 ("4") matches.
      const idx = combatants.findIndex(c => c && String(c.id) === combatantId);
      if (idx < 0) return json({ error: 'combatant not found' }, 404);

      const target = combatants[idx];
      const existing = Array.isArray(target.playerNotes) ? target.playerNotes : [];
      const authoredByMe = existing.filter(n => n && n.authorCharId === auth.character.id).length;
      if (authoredByMe >= INITIATIVE_NOTES.MAX_NOTES_PER_CHARACTER) {
        return json({ error: 'note limit reached for this encounter' }, 400);
      }

      const note = {
        id: 'n_' + Math.random().toString(36).slice(2, 10),
        combatantId,
        authorCharId: auth.character.id,
        authorName: auth.character.name || '',
        body: body.body.toString(),
        visibility: body.visibility,
        createdAt: Date.now(),
      };
      target.playerNotes = existing.concat([note]);
      combatants[idx] = target;
      state.combatants = combatants;
      await kvPut(env, 'initiative_state', state);
      return json({ ok: true, note });
    }

    // ── Queue a combat action from a player's phone ─────────────────
    // Auth: body.characterId + body.code. Body: { kind, value, nonce }.
    // Only the player's own character, and only what the DM currently allows
    // (INITIATIVE_NOTES.validateAction). The War Table picks it up on its next
    // poll. `nonce` makes a retried request harmless.
    if (body?.type === 'initiative_action') {
      const auth = await verifyCharacterAuth(body, env);
      if (!auth.ok) return json({ error: auth.error }, 401);
      const state = await kvGet(env, 'initiative_state', {});
      const v = INITIATIVE_NOTES.validateAction(state, auth.character, body);
      if (!v.ok) return json({ error: v.error }, 400);
      if (!env.DND_STORE) return json({ error: 'KV not bound' }, 500);

      const key = 'initiative_inbox:' + auth.character.id;
      const queue = await kvGet(env, key, []);
      const nonce = (body.nonce || '').toString().slice(0, 40);
      const dupe = nonce && queue.find(a => a.nonce === nonce);
      if (dupe) return json({ ok: true, at: dupe.at });
      const last = queue[queue.length - 1];
      const at = Math.max(Date.now(), last ? last.at + 1 : 0);
      queue.push({ ...v.action, at, nonce });
      try {
        await env.DND_STORE.put(key, JSON.stringify(queue.slice(-20)), { expirationTtl: 86400 });
      } catch {
        return json({ error: 'busy, try again' }, 503);   // KV allows one write a second per key
      }
      return json({ ok: true, at });
    }

    // ── Delete a note on a combatant ────────────────────────────────
    // Auth: player creds (body.characterId + body.code) OR DM headers.
    // Only the note's author can delete their own; DM can delete any.
    if (body?.type === 'initiative_note_delete') {
      // Determine viewer (player vs DM). Try player creds first.
      let viewer = null;
      if (body.characterId && body.code) {
        const a = await verifyCharacterAuth(body, env);
        if (!a.ok) return json({ error: a.error }, 401);
        viewer = { role: 'player', characterId: a.character.id };
      } else {
        const dm = await verifyDMAuth(request, env);
        if (!dm.ok) return json({ error: 'player or DM auth required' }, 401);
        viewer = { role: 'dm' };
      }

      const combatantId = (body.combatantId || '').toString();
      const noteId      = (body.noteId      || '').toString();
      if (!combatantId || !noteId) return json({ error: 'combatantId and noteId required' }, 400);

      const state = await kvGet(env, 'initiative_state', { combatants: [] });
      const combatants = Array.isArray(state.combatants) ? state.combatants : [];
      // Combatant ids are numbers in KV (DM tracker uid is ++_id) but the
      // incoming combatantId is coerced to a string above. Stringify the
      // KV-side id for the comparison so 4 ("4") matches.
      const idx = combatants.findIndex(c => c && String(c.id) === combatantId);
      if (idx < 0) return json({ error: 'combatant not found' }, 404);

      const existing = Array.isArray(combatants[idx].playerNotes) ? combatants[idx].playerNotes : [];
      const note = existing.find(n => n && n.id === noteId);
      if (!note) return json({ error: 'note not found' }, 404);
      if (!INITIATIVE_NOTES.canDeleteNote(note, viewer)) {
        return json({ error: 'not allowed to delete that note' }, 403);
      }

      combatants[idx].playerNotes = existing.filter(n => n && n.id !== noteId);
      state.combatants = combatants;
      await kvPut(env, 'initiative_state', state);
      return json({ ok: true });
    }

    // ── Brew a potion (player or DM) ──────────────────────────
    // Auth: player (characterId + code) OR DM headers (test-brew, no consume).
    // Resolution + ingredient consumption happen server-side so the potion
    // and negative lists never reach the browser except as the result.
    if (body?.type === 'brew') {
      const characterId = (body.characterId || '').toString();
      const code        = (body.code || '').toString();
      let isDM = false;
      if (code && characterId) {
        const chars = await kvGet(env, 'characters', []);
        const me = chars.find(c => c.id === characterId);
        if (!me || me.code !== code) return json({ error: 'invalid character or code' }, 401);
      } else {
        const auth = await verifyDMAuth(request, env);
        if (!auth.ok) return json({ error: 'player code or DM auth required' }, 401);
        isDM = true;
      }

      const ingredients = await kvGet(env, 'potion_ingredients', []);
      const potions     = await kvGet(env, 'potions', []);
      const negatives   = await kvGet(env, 'negative_potions', []);
      const ids = Array.isArray(body.ingredientIds) ? body.ingredientIds.map(String) : [];
      const res = brewResolve(ingredients, potions, negatives, ids, body.rollTotal, body.category, body.intendedPotionId);
      if (res.error) return json({ error: res.error }, 400);

      // Consume the three ingredients from the character's inventory. A failed
      // or sludge brew still consumes. DM test-brews without an inventory don't.
      let consumed = false, inventory = null;
      if (characterId) {
        const invAll = await kvGet(env, 'potion_inventories', {}) || {};
        const inv = Array.isArray(invAll[characterId]) ? invAll[characterId] : [];
        const holds = id => { const e = inv.find(x => x.ingredientId === id); return e && (e.qty || 0) > 0; };
        const haveAll = ids.every(holds);
        if (!haveAll && !isDM) return json({ error: 'You do not hold all three of those ingredients.' }, 400);
        if (haveAll) {
          ids.forEach(id => { const e = inv.find(x => x.ingredientId === id); if (e) e.qty = (e.qty || 0) - 1; });
          invAll[characterId] = inv.filter(x => (x.qty || 0) > 0);
          await kvPut(env, 'potion_inventories', invAll);
          consumed = true;
          inventory = invAll[characterId];
        }
      }

      // Learn the recipe on a clean success (the intended/official potion).
      // A masterful "choose" is recorded separately once the player picks
      // (via record_recipe). Only real characters keep a recipe book.
      let learned = false, recipes = null;
      if (characterId) {
        const recAll = await kvGet(env, 'potion_recipes', {}) || {};
        if (res.outcome === 'success' && res.potion) {
          learned = addRecipe(recAll, characterId, ids, res.potion, 'brew');
          if (learned) await kvPut(env, 'potion_recipes', recAll);
        }
        recipes = Array.isArray(recAll[characterId]) ? recAll[characterId] : [];
      }
      return json({ ok: true, ...res, consumed, inventory, learned, recipes });
    }

    // ── Record a discovered recipe (player) ───────────────────
    // Used when a masterful "choose" brew lets the player pick which potion
    // they crafted. Server re-validates that the combo can actually produce
    // the chosen potion before saving, so players can't fabricate recipes.
    if (body?.type === 'record_recipe') {
      const characterId = (body.characterId || '').toString();
      const code        = (body.code || '').toString();
      if (!characterId || !code) return json({ error: 'characterId and code required' }, 400);
      const chars = await kvGet(env, 'characters', []);
      const me = chars.find(c => c.id === characterId);
      if (!me || me.code !== code) return json({ error: 'invalid character or code' }, 401);

      const ingredients = await kvGet(env, 'potion_ingredients', []);
      const potions     = await kvGet(env, 'potions', []);
      const ids = Array.isArray(body.ingredientIds) ? body.ingredientIds.map(String) : [];
      if (ids.length !== 3 || new Set(ids).size !== 3) return json({ error: 'Need three unique ingredients.' }, 400);
      const potion = potions.find(p => p.id === body.potionId);
      if (!potion) return json({ error: 'Unknown potion.' }, 400);
      const sums = attrSums(ingredients, ids);
      if (!sums) return json({ error: 'Unknown ingredient.' }, 400);
      if (sums[potion.category] !== potion.number) return json({ error: 'That combo does not brew that potion.' }, 400);

      const recAll = await kvGet(env, 'potion_recipes', {}) || {};
      const learned = addRecipe(recAll, characterId, ids, potion, 'brew');
      if (learned) await kvPut(env, 'potion_recipes', recAll);
      return json({ ok: true, learned, recipes: Array.isArray(recAll[characterId]) ? recAll[characterId] : [] });
    }

    // ── Player edits a playerEditable sheet section ────────────
    // Per-section write: replaces ONLY that section's fields/body, so a
    // player edit can't clobber DM edits elsewhere on the sheet.
    if (body?.type === 'sheet_update') {
      const auth = await verifyCharacterAuth(body, env);
      if (!auth.ok) return json({ error: auth.error }, 401);
      const characterId = auth.character.id;

      const sectionId = (body.sectionId || '').toString();
      if (!sectionId) return json({ error: 'sectionId required' }, 400);

      const C = PLAYER_CONTENT;
      let fields = null;
      if (body.fields !== undefined) {
        if (!Array.isArray(body.fields) || body.fields.length > C.SHEET_MAX_FIELDS)
          return json({ error: `fields must be an array of at most ${C.SHEET_MAX_FIELDS}` }, 400);
        fields = body.fields.map(f => ({
          id: (f && f.id ? String(f.id) : 'f_' + Math.random().toString(36).slice(2, 9)),
          label: (f && f.label || '').toString().slice(0, C.SHEET_LABEL_MAX),
          value: (f && f.value || '').toString().slice(0, C.SHEET_FIELD_MAX),
        }));
      }
      let newBody = null;
      if (body.body !== undefined) {
        newBody = (body.body || '').toString();
        if (newBody.length > C.SHEET_BODY_MAX) return json({ error: `body too long (max ${C.SHEET_BODY_MAX})` }, 400);
      }
      if (fields === null && newBody === null) return json({ error: 'nothing to update' }, 400);

      const sheets = await kvGet(env, 'character_sheets', []);
      const sheet = (Array.isArray(sheets) ? sheets : []).find(s => s && String(s.id) === String(characterId));
      if (!sheet) return json({ error: 'no sheet for this character' }, 404);
      const section = (sheet.sections || []).find(sec => sec && String(sec.id) === sectionId);
      if (!section) return json({ error: 'unknown section' }, 404);
      if (section.playerEditable !== true || section.dmOnly === true)
        return json({ error: 'this section is not player-editable' }, 403);

      if (fields !== null) section.fields = fields;
      if (newBody !== null) section.body = newBody;
      sheet.updatedAt = new Date().toISOString();
      const ok = await kvPut(env, 'character_sheets', sheets);
      if (!ok) return json({ error: 'KV not bound' }, 500);
      return json({ ok: true, sheet: sheetForCharacter(sheets, characterId) });
    }

    // ── Player note create/update ──────────────────────────────
    if (body?.type === 'player_note') {
      const auth = await verifyCharacterAuth(body, env);
      if (!auth.ok) return json({ error: auth.error }, 401);
      const characterId = auth.character.id;

      const C = PLAYER_CONTENT;
      const entityType = (body.entityType || 'general').toString();
      if (!C.NOTE_ENTITY_TYPES.includes(entityType)) return json({ error: 'invalid entityType' }, 400);
      const entityId = entityType === 'general' ? null : ((body.entityId || '').toString() || null);
      const title = (body.title || '').toString().slice(0, C.NOTE_TITLE_MAX);
      const noteBody = (body.body || '').toString();
      if (!noteBody.trim()) return json({ error: 'note body required' }, 400);
      if (noteBody.length > C.NOTE_BODY_MAX) return json({ error: `note too long (max ${C.NOTE_BODY_MAX})` }, 400);

      const notesAll = await kvGet(env, 'player_notes', {}) || {};
      const mine = Array.isArray(notesAll[characterId]) ? notesAll[characterId] : [];
      const now = Date.now();
      let note;
      if (body.noteId) {
        note = mine.find(n => n && n.id === body.noteId);
        if (!note) return json({ error: 'unknown note' }, 404);
        note.entityType = entityType;
        note.entityId = entityId;
        note.title = title;
        note.body = noteBody;
        note.updatedAt = now;
      } else {
        if (mine.length >= C.NOTES_PER_CHARACTER)
          return json({ error: `note limit reached (${C.NOTES_PER_CHARACTER})` }, 400);
        note = {
          id: 'pn_' + now.toString(36) + Math.random().toString(36).slice(2, 8),
          entityType, entityId, title, body: noteBody,
          createdAt: now, updatedAt: now,
        };
        mine.push(note);
      }
      notesAll[characterId] = mine;
      const ok = await kvPut(env, 'player_notes', notesAll);
      if (!ok) return json({ error: 'KV not bound' }, 500);
      return json({ ok: true, note, notes: mine });
    }

    // ── Player note delete (own via creds, any via DM headers) ──
    if (body?.type === 'player_note_delete') {
      const noteId = (body.noteId || '').toString();
      if (!noteId) return json({ error: 'noteId required' }, 400);

      let ownerId = null;
      const dm = await verifyDMAuth(request, env);
      if (dm.ok) {
        ownerId = (body.characterId || '').toString();
        if (!ownerId) return json({ error: 'characterId (note owner) required' }, 400);
      } else {
        const auth = await verifyCharacterAuth(body, env);
        if (!auth.ok) return json({ error: auth.error }, 401);
        ownerId = auth.character.id;
      }

      const notesAll = await kvGet(env, 'player_notes', {}) || {};
      const mine = Array.isArray(notesAll[ownerId]) ? notesAll[ownerId] : [];
      const idx = mine.findIndex(n => n && n.id === noteId);
      if (idx < 0) return json({ error: 'unknown note' }, 404);
      mine.splice(idx, 1);
      notesAll[ownerId] = mine;
      const ok = await kvPut(env, 'player_notes', notesAll);
      if (!ok) return json({ error: 'KV not bound' }, 500);
      return json({ ok: true });
    }

    // ── Player marks whispers read ─────────────────────────────
    if (body?.type === 'journals_read') {
      const auth = await verifyCharacterAuth(body, env);
      if (!auth.ok) return json({ error: auth.error }, 401);
      const characterId = auth.character.id;

      const ids = Array.isArray(body.journalIds) ? body.journalIds.map(String) : [];
      const journals = await kvGet(env, 'journals', []);
      const myIds = new Set(journals.filter(j => j.characterId === characterId).map(j => String(j.id)));

      const readsAll = await kvGet(env, 'journal_reads', {}) || {};
      const prev = Array.isArray(readsAll[characterId]) ? readsAll[characterId] : [];
      // Union with previous, keep only ids that still exist (self-pruning), cap.
      const merged = [...new Set([...prev, ...ids])]
        .filter(id => myIds.has(String(id)))
        .slice(0, PLAYER_CONTENT.READS_MAX);
      readsAll[characterId] = merged;
      const ok = await kvPut(env, 'journal_reads', readsAll);
      if (!ok) return json({ error: 'KV not bound' }, 500);
      return json({ ok: true, readIds: merged });
    }

    // ── DM-only writes ────────────────────────────────────────
    // player_notes / journal_reads are deliberately NOT here — those keys
    // hold player-authored data and must never be whole-blob clobbered.
    const DM_WRITE_TYPES = ['initiative_state','map_data','map_data_dm','characters','journals','npcs','timeline','potion_ingredients','potions','negative_potions','potion_inventories','potion_recipes','potion_library','bestiary','bestiary_custom','encounters','feature_library','combat_drafts','character_sheets','rules'];
    if (DM_WRITE_TYPES.includes(body?.type)) {
      const auth = await verifyDMAuth(request, env);
      if (!auth.ok) return json({ error: 'DM auth required' }, 401);

      // Notes-preservation merge for initiative_state: the DM tracker never
      // authors playerNotes, so KV is authoritative for that field. Copy prev
      // notes forward by combatant.id so DM HP/condition writes don't clobber
      // player-authored notes (spec §4.5).
      let payload = body.payload;
      if (body.type === 'initiative_state') {
        const prev = await kvGet(env, 'initiative_state', { combatants: [] });
        payload = INITIATIVE_NOTES.mergeDMWritePreservingNotes(prev, body.payload || { combatants: [] });
      }

      // Encounter-specific validation + server-stamped updatedAt.
      if (body.type === 'encounters') {
        const errs = validateEncountersPayload(body.payload);
        if (errs.length) return json({ error: 'validation failed', details: errs }, 400);
        if (Array.isArray(body.payload)) {
          const reqDate = new Date().toISOString();
          payload = body.payload.map(e => (e && typeof e === 'object') ? { ...e, updatedAt: reqDate } : e);
        }
      }

      const ok = await kvPut(env, body.type, payload);
      if (!ok) return json({ error: 'KV not bound' }, 500);
      return json({ ok: true, ...(auth.warning ? { warning: auth.warning } : {}) });
    }

    // ── Forward a perk selection to Discord ───────────────────
    // Any login may send one (the Ledger requires a login too). Only the
    // embed is forwarded, with mentions disabled, so this can't be used as
    // an open relay into the channel and claim codes never reach Discord.
    if (body?.type !== 'perk_submission') return json({ error: 'unknown type' }, 400);
    const dm = await verifyDMAuth(request, env);
    if (!dm.ok) {
      const player = await verifyCharacterAuth(body, env);
      if (!player.ok) return json({ error: player.error }, 401);
    }
    if (!Array.isArray(body.embeds) || body.embeds.length !== 1) return json({ error: 'one embed required' }, 400);
    if (!env.DISCORD_WEBHOOK_URL) return json({ error: 'Discord is not set up on the server yet' }, 500);
    const res = await fetch(env.DISCORD_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ embeds: body.embeds, allowed_mentions: { parse: [] } })
    });
    return json(res.ok ? { ok: true } : { error: 'Discord refused the message (HTTP ' + res.status + ')' }, res.ok ? 200 : 502);
  }
};
