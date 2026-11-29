/* =======================================================================
   Kalshi NFL Value Model.
   Team composite: nflverse's per-team-week stats (real EPA, yards, points,
   turnovers), proxied+aggregated server-side since neither ESPN nor
   nflverse's actual data files support CORS for direct browser calls.
   Player ratings, depth charts, injuries: ESPN's hidden API, same proxy.
   Everything else (market inputs, trade log, matchup data/accuracy
   tracking) mirrors the baseball model's proven pattern.
   ======================================================================= */

// NFL seasons are named for the year they kick off in (games in Jan/Feb belong to the
// PRIOR year's season label), so roll over Jan/Feb to the previous year here too -- same
// rule server.py uses for the team composite. Player ratings try CURRENT_SEASON first and
// fall back to FALLBACK_SEASON per player, so this needs no manual update once 2026 games
// start rolling in -- it switches over on its own.
const NFL_SEASON_YEAR = (function () {
  const now = new Date();
  const m = now.getUTCMonth() + 1; // 1-12
  return m >= 3 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
})();
const CURRENT_SEASON = String(NFL_SEASON_YEAR);
const FALLBACK_SEASON = String(NFL_SEASON_YEAR - 1);

let lastCalc = null;
let nflTeamsCache = null;
let lastFetchedSeason = { A: null, B: null }; // which season each side's team stats actually came from

function $(id) { return document.getElementById(id); }
function val(id) { return parseFloat($(id).value); }
function txt(id) { return $(id).value.trim(); }

/* ---------------------------- math helpers (same formulas as the baseball model) ---------------------------- */
function fmtPct(x) { return (x * 100).toFixed(1) + '%'; }
function fmtPts(x) { return (x >= 0 ? '+' : '') + (x * 100).toFixed(1) + ' pts'; }
function z(value, mean, sd) { return sd ? (value - mean) / sd : 0; }
function logistic(x, scale) { return 1 / (1 + Math.pow(10, -x / scale)); }
function log5(pA, pB) { const den = pA + pB - 2 * pA * pB; return den <= 0 ? 0.5 : (pA - pA * pB) / den; }
// Kalshi's fee per contract at a given price (0.07 x price x (1 - price), ~1.75c max at 50c), and the
// all-in cost of one contract. Edge, EV and Kelly all use the all-in cost, so the recommendation only
// fires when the model beats what you'd actually pay.
function feePerContract(price) { return (price <= 0 || price >= 1) ? 0 : 0.07 * price * (1 - price); }
function effectivePrice(price) { return price + feePerContract(price); }
function kellyFraction(p, price) {
  if (price <= 0 || price >= 1) return 0;
  const b = (1 - price) / price, q = 1 - p;
  return Math.max(0, (b * p - q) / b);
}
function safeDiv(a, b) { return b ? a / b : 0; }
function fmtNum(x, d) { return (x === null || x === undefined || isNaN(x)) ? '—' : Number(x).toFixed(d === undefined ? 1 : d); }

/* ---------------------------- weights: auto-normalize a set of "w<Key>" sliders to sum to 1 ---------------------------- */
function weights(prefix, keys) {
  const w = {};
  let sum = 0;
  keys.forEach(k => { w[k] = val(prefix + k) || 0; sum += w[k]; });
  if (sum > 0) keys.forEach(k => { w[k] /= sum; });
  return w;
}

/* ---------------------------- server proxy fetch helpers ---------------------------- */
// Shared by every proxy call. If server.py isn't actually running behind this page (opened as
// a bare file, or through some other static-file previewer with no /api routes), the fetch
// often still "succeeds" -- it just gets an HTML page back instead of JSON, and .json() on that
// throws a cryptic "Unexpected token '<'..." error. Checking content-type first turns that into
// a plain, actionable message instead.
async function fetchJson(url) {
  const res = await fetch(url);
  const contentType = res.headers.get('content-type') || '';
  if (contentType.indexOf('application/json') === -1) {
    throw new Error('Server isn\'t running — start it via the "Kalshi Value Models" desktop shortcut, or run "python server.py" from the kalshi-calculator- folder.');
  }
  const data = await res.json();
  if (!res.ok) throw new Error((data && data.error) || ('Server returned ' + res.status));
  return data;
}
async function espnGet(path) { return fetchJson('/api/espn/site' + path); }
async function espnWebGet(path) { return fetchJson('/api/espn/web' + path); }
async function teamSummaryGet(team, season) {
  // No season given -> let the server pick (tries current NFL season, falls back to the
  // prior completed one automatically). Passing one explicitly overrides that.
  const qs = season ? ('?season=' + encodeURIComponent(season)) : '';
  return fetchJson('/api/nfl/team-summary/' + encodeURIComponent(team) + qs);
}

/* ---------------------------- team resolution ---------------------------- */
async function getNflTeams() {
  if (nflTeamsCache) return nflTeamsCache;
  const data = await espnGet('/teams?limit=32');
  nflTeamsCache = data.sports[0].leagues[0].teams.map(t => t.team);
  return nflTeamsCache;
}
function findTeam(query, teams) {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  const exact = teams.find(t =>
    t.abbreviation.toLowerCase() === q || t.displayName.toLowerCase() === q ||
    t.name.toLowerCase() === q || (t.shortDisplayName || '').toLowerCase() === q);
  if (exact) return exact;
  return teams.find(t =>
    t.displayName.toLowerCase().includes(q) || t.name.toLowerCase().includes(q) ||
    (t.location || '').toLowerCase().includes(q)) || null;
}
// Prefers the "dark" logo rendition ESPN publishes for most teams (meant for exactly this --
// a dark background) over the plain/default one, which sometimes has thin dark outlines that
// all but disappear on this page's own dark background.
function teamLogoUrl(team) {
  const logos = team.logos || [];
  const dark = logos.find(function (l) { return l.rel && l.rel.indexOf('dark') !== -1; });
  return (dark || logos[0] || {}).href || '';
}
function applyTeamBadge(side, team) {
  $('mbName' + side).textContent = team.displayName;
  const logo = $('mbLogo' + side);
  logo.classList.remove('loaded');
  logo.onload = function () { logo.classList.add('loaded'); };
  logo.onerror = function () { logo.classList.remove('loaded'); };
  logo.src = teamLogoUrl(team);

  // Full-page split background (see .team-bg in football.html) -- tints that side toward the
  // team's real color and watermarks their logo, once resolved.
  document.documentElement.style.setProperty('--team-' + side.toLowerCase() + '-color', '#' + (team.color || (side === 'A' ? '4fb0c6' : 'c9a24b')));
  const bgLogo = $('teamBgLogo' + side);
  if (bgLogo) {
    bgLogo.classList.remove('loaded');
    bgLogo.onload = function () { bgLogo.classList.add('loaded'); };
    bgLogo.onerror = function () { bgLogo.classList.remove('loaded'); };
    bgLogo.src = teamLogoUrl(team);
  }
  logo.alt = team.displayName + ' logo';
}
async function resolveAndBadge(side) {
  const name = txt(side === 'A' ? 'teamAName' : 'teamBName');
  if (!name) return;
  try {
    const teams = await getNflTeams();
    const team = findTeam(name, teams);
    if (team) applyTeamBadge(side, team);
  } catch (e) { /* cosmetic only */ }
}

/* ---------------------------- injuries (league-wide, one call) ---------------------------- */
// The injury report's athlete object has no bare id field -- extract it from the player-card link.
function extractAthleteId(athlete) {
  if (!athlete || !athlete.links) return null;
  for (const l of athlete.links) {
    const m = /\/id\/(\d+)\//.exec(l.href || '');
    if (m) return m[1];
  }
  return null;
}
const INACTIVE_STATUSES = ['out', 'injured reserve', 'ir', 'suspended', 'pup', 'physically unable to perform', 'reserve/pup'];

async function getInjuriesByAthleteId() {
  const data = await espnGet('/injuries');
  const map = {};
  (data.injuries || []).forEach(function (teamGroup) {
    (teamGroup.injuries || []).forEach(function (inj) {
      const id = extractAthleteId(inj.athlete);
      if (!id) return;
      const statusText = inj.status || (inj.type && inj.type.description) || 'Unknown';
      map[id] = {
        status: statusText,
        detail: inj.details && inj.details.type,
        inactive: INACTIVE_STATUSES.indexOf(statusText.toLowerCase()) !== -1
      };
    });
  });
  return map;
}

// This league-wide widget turns out to miss real, current designations -- confirmed live: a
// player on Reserve/PUP recovering from surgery showed "Out" on his own team's roster listing
// but never appeared in /injuries at all, apparently because that widget tracks this-week's
// questionable/doubtful-type calls more reliably than season-long PUP/IR designations. Each
// player's OWN roster entry carries the same status directly (roster.athletes[].injuries[]),
// so this pulls it per team instead -- only 2 calls since depth charts only ever compare 2
// teams, and it's merged on TOP of the league-wide map in fetchMatchup() below (roster wins on
// any overlap, since it's the more current of the two; the league-wide feed stays as a fallback
// for anything the roster fetch doesn't carry, e.g. a KEY player's status on the OTHER side of
// this matchup if that team's own roster call happened to fail).
async function getRosterInjuriesByAthleteId(teamAbbrev) {
  const data = await espnGet('/teams/' + teamAbbrev.toLowerCase() + '/roster');
  const map = {};
  (data.athletes || []).forEach(function (group) {
    (group.items || []).forEach(function (player) {
      const injuries = player.injuries || [];
      if (!injuries.length) return;
      const latest = injuries.slice().sort(function (a, b) { return (b.date || '').localeCompare(a.date || ''); })[0];
      const statusText = latest.status || 'Unknown';
      map[player.id] = {
        status: statusText,
        detail: null,
        inactive: INACTIVE_STATUSES.indexOf(statusText.toLowerCase()) !== -1
      };
    });
  });
  return map;
}

/* ---------------------------- depth chart ---------------------------- */
async function getDepthChart(teamAbbrev) {
  const data = await espnGet('/teams/' + teamAbbrev.toLowerCase() + '/depthcharts');
  const groups = data.depthchart || [];
  const offenseGroup = groups.find(function (g) { return g.positions && g.positions.qb; });
  const defenseGroup = groups.find(function (g) {
    return g !== offenseGroup && g.name !== 'Special Teams' && g.positions && Object.keys(g.positions).length > 0;
  });
  return { offenseGroup: offenseGroup || null, defenseGroup: defenseGroup || null };
}
// One call returns every season ESPN has on file for this player, across every stat category
// (passing/rushing/receiving/defensive/kicking/punting -- whichever apply). Cached per athlete
// so the stats modal and the depth-chart usage ranking below (reorderSlotsByUsage) share one
// fetch instead of two whenever the same player shows up in both.
const playerCategoriesCache = {}; // athleteId -> Promise<categories[]>
function getPlayerCategories(athleteId) {
  if (!playerCategoriesCache[athleteId]) {
    playerCategoriesCache[athleteId] = espnWebGet('/athletes/' + athleteId + '/stats').then(function (data) { return data.categories || []; });
  }
  return playerCategoriesCache[athleteId];
}
function escapeAttr(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/"/g, '&quot;'); }

function buildSlotList(group) {
  if (!group) return [];
  return Object.keys(group.positions).map(function (key) {
    const posData = group.positions[key];
    return {
      key: key,
      abbrev: (posData.position && posData.position.abbreviation) || key.toUpperCase(),
      athletes: posData.athletes || []
    };
  });
}
/* ---------------------------- depth chart + injuries rendering ---------------------------- */
const OFFENSE_ORDER = ['qb', 'rb', 'wr1', 'wr2', 'wr3', 'te', 'lt', 'lg', 'c', 'rg', 'rt'];
const DEFENSE_HINT_ORDER = ['lde', 'ldt', 'ndt', 'rdt', 'rde', 'wlb', 'mlb', 'slb', 'lolb', 'rolb', 'ilb', 'lcb', 'rcb', 'nb', 'ss', 'fs'];
function sortSlots(slots, hintOrder) {
  return slots.slice().sort(function (a, b) {
    const ia = hintOrder.indexOf(a.key), ib = hintOrder.indexOf(b.key);
    if (ia === -1 && ib === -1) return a.key.localeCompare(b.key);
    if (ia === -1) return 1;
    if (ib === -1) return -1;
    return ia - ib;
  });
}

/* ---------------------------- depth chart: rank by season usage, not this week's ESPN order ---------------------------- */
// ESPN's own depth-chart feed silently re-sorts week to week to reflect who's actually playing --
// an injured starter can end up several slots down with a healthy backup shown "first" instead
// (verified live: Arizona's RB slot currently lists a rookie, then two backups, THEN James
// Conner -- their actual starter, on IR -- ahead of only one other injured player). This re-sorts
// each slot by real usage instead, so the player who's actually done the job stays on top through
// a short-term injury, struck through rather than quietly losing their spot to whoever's filling
// in this week.
function usageStatForSlotKey(key, isOffense) {
  if (!isOffense) return ['defensive', 'totalTackles'];
  if (key === 'qb') return ['passing', 'passingAttempts'];
  if (key === 'rb') return ['rushing', 'rushingAttempts'];
  if (key.indexOf('wr') === 0 || key === 'te') return ['receiving', 'receivingTargets'];
  return null; // offensive line -- no per-play usage stat exists to rank by; keep ESPN's own order
}

const usageStatCache = {}; // "athleteId|category|field" -> Promise<number>
function getPlayerUsageStat(athleteId, category, field) {
  const cacheKey = athleteId + '|' + category + '|' + field;
  if (!usageStatCache[cacheKey]) {
    usageStatCache[cacheKey] = (async function () {
      try {
        const cats = await getPlayerCategories(athleteId);
        const cat = cats.find(function (c) { return c.name === category; });
        if (!cat || !cat.names || !cat.statistics || !cat.statistics.length) return 0;
        const gpIdx = cat.names.indexOf('gamesPlayed');
        const fieldIdx = cat.names.indexOf(field);
        if (fieldIdx === -1) return 0;
        // The most recent season where they played close to a full slate (>=6 games) is the
        // best read on "who this player really is" -- an injury-shortened season (this year's
        // or even last year's) shouldn't make a real starter look like a career backup. Falls
        // back to whatever's most recent if nothing qualifies within the seasons on file.
        //
        // Capped to the last 3 seasons (this year and the 2 before it) -- confirmed live this
        // was letting a stale old season outrank a current one: Dallas's real backup QB (Sam
        // Howell, a full-time starter for Washington back in 2023, 612 attempts that year, but
        // only a fringe backup since) was outranking Dak Prescott (2025's real starter, 600
        // attempts) purely because 612 > 600, with no regard for the fact that one of those
        // seasons is 3 years staler than the other. Without the cap, a good season from years
        // ago can beat a current starter's normal season on a pure raw-number technicality.
        const rows = cat.statistics.slice().sort(function (a, b) {
          return (b.season ? b.season.year : 0) - (a.season ? a.season.year : 0);
        });
        const qualifying = gpIdx === -1 ? null : rows.find(function (s) {
          const year = s.season ? s.season.year : 0;
          return parseFloat(s.stats[gpIdx]) >= 6 && year >= NFL_SEASON_YEAR - 2;
        });
        const row = qualifying || rows[0];
        const v = parseFloat(row.stats[fieldIdx]);
        return isNaN(v) ? 0 : v;
      } catch (e) { return 0; } // one player's stats failing to load shouldn't break the whole ranking
    })();
  }
  return usageStatCache[cacheKey];
}

// Mutates each slot's .athletes into usage-ranked order in place (only for slots where a usage
// stat applies and there's more than one name to rank); returns the same array for convenience.
async function reorderSlotsByUsage(slots, isOffense) {
  const fetches = [];
  slots.forEach(function (slot) {
    const sig = usageStatForSlotKey(slot.key, isOffense);
    if (!sig || slot.athletes.length < 2) return;
    slot.athletes.forEach(function (a) {
      fetches.push(getPlayerUsageStat(a.id, sig[0], sig[1]).then(function (usage) { a._usage = usage; }));
    });
  });
  if (fetches.length) await Promise.all(fetches);
  slots.forEach(function (slot) {
    const sig = usageStatForSlotKey(slot.key, isOffense);
    if (!sig || slot.athletes.length < 2) return;
    slot.athletes = slot.athletes
      .map(function (a, i) { return { a: a, i: i }; })
      .sort(function (x, y) { return (y.a._usage - x.a._usage) || (x.i - y.i); }) // higher usage first; ties keep ESPN's own relative order
      .map(function (x) { return x.a; });
  });
  return slots;
}

/* ---------------------------- league ranks (1 = best) next to each stat ---------------------------- */
// Ranks come from the same nflverse season the stats were fetched from (server ranks all 32
// teams; "lower is better" stats like yards allowed rank the smallest number 1st). Display only --
// they go stale if a stat is edited by hand, which is fine: they describe the fetched numbers.
const RANK_INPUT_TO_SUMMARY = {
  EpaDiff: 'epaDifferential', PointsFor: 'pointsFor', PointsAgainst: 'pointsAgainst', TurnoverMargin: 'turnoverMargin',
  OffPassEpa: 'offPassingEpa', DefEpaAllowed: 'defEpaAllowed', YardsDiff: 'totalYardsDiff', OffRushEpa: 'offRushEpa',
  OffRushYards: 'offRushYards', DefRushYards: 'defRushYardsAllowed', OffTotalYards: 'offTotalYards', DefTotalYards: 'defTotalYardsAllowed',
  DefPassYards: 'defPassYardsAllowed', OffPassYards: 'offPassingYards', PassingCpoe: 'passingCpoe', PuntAttempts: 'puntAttempts',
  SacksSuffered: 'sacksSuffered', DefQbHits: 'defQbHits'
};
function ordinal(n) { const s = ['th', 'st', 'nd', 'rd'], v = n % 100; return n + (s[(v - 20) % 10] || s[v] || s[0]); }
function renderRanks(side, data) {
  Object.keys(RANK_INPUT_TO_SUMMARY).forEach(function (k) {
    const el = $('rank' + k + side);
    if (!el) return;
    const r = data && data.ranks ? data.ranks[RANK_INPUT_TO_SUMMARY[k]] : null;
    if (!r) { el.textContent = ''; el.className = 'stat-rank'; el.title = ''; return; }
    const n = data.teams || 32;
    el.textContent = ordinal(r);
    el.className = 'stat-rank' + (r <= 8 ? ' top' : (r > n - 8 ? ' bottom' : ''));
    el.title = ordinal(r) + ' of ' + n + ' in ' + data.season;
  });
}
async function loadRanks(side, abbrev, season) {
  renderRanks(side, null);
  if (!abbrev || !season) return;
  try {
    renderRanks(side, await fetchJson('/api/nfl/team-ranks/' + encodeURIComponent(abbrev) + '?season=' + encodeURIComponent(season)));
  } catch (e) { /* ranks are cosmetic -- leave them blank */ }
}

/* ---------------------------- main fetch orchestration ---------------------------- */
async function fetchMatchup() {
  const btn = $('fetchBtn');
  const status = $('fetchStatus');
  const nameA = txt('teamAName'), nameB = txt('teamBName');
  if (!nameA || !nameB) { status.textContent = 'Enter both team names first.'; return; }

  btn.disabled = true;
  try {
    status.textContent = 'Looking up teams…';
    const teams = await getNflTeams();
    const teamA = findTeam(nameA, teams), teamB = findTeam(nameB, teams);
    if (!teamA || !teamB) {
      status.textContent = 'Could not match one or both team names.';
      return;
    }
    $('teamAName').value = teamA.displayName;
    $('teamBName').value = teamB.displayName;
    applyTeamBadge('A', teamA);
    applyTeamBadge('B', teamB);

    status.textContent = 'Fetching team season stats…';
    const [summaryA, summaryB] = await Promise.all([
      teamSummaryGet(teamA.abbreviation).catch(function () { return null; }),
      teamSummaryGet(teamB.abbreviation).catch(function () { return null; })
    ]);
    applyTeamSummaryToInputs('A', summaryA);
    applyTeamSummaryToInputs('B', summaryB);
    loadRanks('A', teamA.abbreviation, summaryA && summaryA.season);
    loadRanks('B', teamB.abbreviation, summaryB && summaryB.season);

    status.textContent = 'Fetching depth charts and injuries…';
    const [dcA, dcB, leagueInjuries, rosterInjuriesA, rosterInjuriesB] = await Promise.all([
      getDepthChart(teamA.abbreviation),
      getDepthChart(teamB.abbreviation),
      getInjuriesByAthleteId(),
      getRosterInjuriesByAthleteId(teamA.abbreviation).catch(function () { return {}; }),
      getRosterInjuriesByAthleteId(teamB.abbreviation).catch(function () { return {}; })
    ]);
    // Roster data wins on any overlap -- it's the more current, more complete of the two (see
    // getRosterInjuriesByAthleteId's comment); the league-wide feed just fills in anything a
    // roster call missed or failed on.
    const injuryMap = Object.assign({}, leagueInjuries, rosterInjuriesA, rosterInjuriesB);
    const offSlotsA = buildSlotList(dcA.offenseGroup), defSlotsA = buildSlotList(dcA.defenseGroup);
    const offSlotsB = buildSlotList(dcB.offenseGroup), defSlotsB = buildSlotList(dcB.defenseGroup);

    status.textContent = 'Ranking depth charts by season usage (so an injured starter stays on top)…';
    await Promise.all([
      reorderSlotsByUsage(offSlotsA, true), reorderSlotsByUsage(defSlotsA, false),
      reorderSlotsByUsage(offSlotsB, true), reorderSlotsByUsage(defSlotsB, false)
    ]);
    renderDepthChartGrid(teamA.displayName, offSlotsA, defSlotsA, teamB.displayName, offSlotsB, defSlotsB, injuryMap);
    $('depthChartStatus').textContent = '✓ Depth charts and injury report loaded for both teams.';

    recalc();
    const seasonNote = lastFetchedSeason.A === CURRENT_SEASON || lastFetchedSeason.B === CURRENT_SEASON
      ? ' Team stats: ' + (lastFetchedSeason.A || '?') + '/' + (lastFetchedSeason.B || '?') + ' (switches to ' + CURRENT_SEASON + ' automatically once it has games). Player ratings use ' + CURRENT_SEASON + ' where a player has it, else ' + FALLBACK_SEASON + '.'
      : ' Team stats: ' + FALLBACK_SEASON + ' season (most recent completed — ' + CURRENT_SEASON + ' has no games yet). Player ratings: same, per player.';
    status.textContent = '✓ Loaded ' + teamA.displayName + ' vs ' + teamB.displayName + '.' + seasonNote;
  } catch (err) {
    status.textContent = 'Fetch failed: ' + err.message;
  } finally {
    btn.disabled = false;
  }
}

function renderDepthChartGrid(nameA, offA, defA, nameB, offB, defB, injuryMap) {
  const el = $('depthChartGrid');
  function rowsHtml(slots, hintOrder) {
    return sortSlots(slots, hintOrder).map(function (slot) {
      const names = slot.athletes.slice(0, 3).map(function (a, i) {
        const inj = injuryMap[a.id];
        // Struck-through whenever THEY'RE the one who's out, regardless of which slot position
        // they land in -- previously this only checked the top slot, so an injured starter who'd
        // been bumped down (or, before the usage-ranking above, an injured starter ESPN itself
        // had demoted) showed no strikethrough at all.
        const cls = (inj && inj.inactive) ? 'inactive' : (i === 0 ? 'starter' : 'backup');
        const tag = inj ? '<span class="injury-tag" title="' + (inj.detail || '') + '">' + inj.status + '</span>' : '';
        return '<span class="depth-player clickable ' + cls + '" data-athlete-id="' + a.id +
          '" data-athlete-name="' + escapeAttr(a.displayName) + '" data-pos="' + escapeAttr(slot.abbrev) +
          '" title="Click to see season stats">' + a.displayName + tag + '</span>';
      }).join(' &middot; ');
      return '<div class="depth-pos-row"><span class="depth-pos-label">' + slot.abbrev + '</span>' + (names || '<span class="empty-note">—</span>') + '</div>';
    }).join('');
  }
  function teamBlock(name, off, def) {
    return '<div><h3 style="margin:0 0 8px; font-size:13px; color:var(--ink-muted);">' + name + ' &mdash; Offense</h3>' + rowsHtml(off, OFFENSE_ORDER) +
      '<h3 style="margin:14px 0 8px; font-size:13px; color:var(--ink-muted);">' + name + ' &mdash; Defense</h3>' + rowsHtml(def, DEFENSE_HINT_ORDER) + '</div>';
  }
  el.innerHTML = teamBlock(nameA, offA, defA) + teamBlock(nameB, offB, defB);
}

/* ---------------------------- player stats modal (click a depth chart name) ---------------------------- */
let playerStatsCategories = null; // cached ESPN categories for whichever athlete is currently open

function statsYearOptions() {
  const years = [];
  for (let i = 0; i < 6; i++) years.push(String(NFL_SEASON_YEAR - i));
  return years;
}
function humanizeStatName(name) {
  // camelCase -> "Spaced Words", e.g. "passingYards" -> "Passing Yards"
  return name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/^./, function (c) { return c.toUpperCase(); });
}
async function openPlayerStatsModal(athleteId, playerName, posAbbrev) {
  $('playerStatsModal').classList.remove('hidden');
  $('playerStatsName').textContent = playerName;
  $('playerStatsPos').textContent = posAbbrev || '';
  $('playerStatsBody').innerHTML = '<div class="fetch-status">Loading stats…</div>';

  const yearSelect = $('playerStatsYear');
  yearSelect.innerHTML = '';
  statsYearOptions().forEach(function (y) {
    const opt = document.createElement('option');
    opt.value = y; opt.textContent = y;
    yearSelect.appendChild(opt);
  });
  yearSelect.value = CURRENT_SEASON; // preset to the present year, per the ask

  playerStatsCategories = null;
  try {
    playerStatsCategories = await getPlayerCategories(athleteId);
    renderPlayerStatsForYear(yearSelect.value);
  } catch (err) {
    $('playerStatsBody').innerHTML = '<div class="fetch-status">Could not load stats: ' + err.message + '</div>';
  }
}
function closePlayerStatsModal() {
  $('playerStatsModal').classList.add('hidden');
  playerStatsCategories = null;
}
function loadPlayerStatsForYear() {
  if (!playerStatsCategories) return;
  renderPlayerStatsForYear($('playerStatsYear').value);
}
function renderPlayerStatsForYear(year) {
  const body = $('playerStatsBody');
  if (!playerStatsCategories) { body.innerHTML = '<div class="fetch-status">No data.</div>'; return; }
  let html = '';
  playerStatsCategories.forEach(function (cat) {
    if (!cat.statistics || !cat.names) return;
    const entry = cat.statistics.find(function (s) { return s.season && String(s.season.year) === String(year); });
    if (!entry) return;
    const rows = cat.names.map(function (name, i) {
      const raw = entry.stats[i];
      if (raw === undefined || raw === null || raw === '-' || raw === '') return '';
      return '<tr><td>' + humanizeStatName(name) + '</td><td>' + raw + '</td></tr>';
    }).join('');
    if (!rows) return;
    const label = cat.displayName || humanizeStatName(cat.name || 'Stats');
    html += '<div class="player-stat-cat"><h4>' + label + '</h4><table class="player-stat-table"><tbody>' + rows + '</tbody></table></div>';
  });
  body.innerHTML = html || '<div class="fetch-status">No stats found for ' + year + '.</div>';
}
// One delegated listener covers every player name, present and future re-renders alike --
// no need to re-attach after each fetchMatchup() rebuilds the depth chart grid.
document.getElementById('depthChartGrid').addEventListener('click', function (e) {
  const el = e.target.closest('.depth-player');
  if (!el || !el.dataset.athleteId) return;
  openPlayerStatsModal(el.dataset.athleteId, el.dataset.athleteName, el.dataset.pos);
});

function applyTeamSummaryToInputs(side, s) {
  if (!s) return;
  lastFetchedSeason[side] = s.season;
  $('epaDiff' + side).value = fmtNum(s.epaDifferential, 3);
  $('pointsFor' + side).value = fmtNum(s.pointsFor, 1);
  $('pointsAgainst' + side).value = fmtNum(s.pointsAgainst, 1);
  $('turnoverMargin' + side).value = fmtNum(s.turnoverMargin, 3);
  $('offPassEpa' + side).value = fmtNum(s.offPassingEpa, 3);
  $('defEpaAllowed' + side).value = fmtNum(s.defEpaAllowed, 3);
  $('yardsDiff' + side).value = fmtNum(s.totalYardsDiff, 1);
  $('offRushEpa' + side).value = fmtNum(s.offRushEpa, 3);
  $('offRushYards' + side).value = fmtNum(s.offRushYards, 1);
  $('defRushYards' + side).value = fmtNum(s.defRushYardsAllowed, 1);
  $('offTotalYards' + side).value = fmtNum(s.offTotalYards, 1);
  $('defTotalYards' + side).value = fmtNum(s.defTotalYardsAllowed, 1);
  $('defPassYards' + side).value = fmtNum(s.defPassYardsAllowed, 1);
  $('offPassYards' + side).value = fmtNum(s.offPassingYards, 1);
  $('passingCpoe' + side).value = fmtNum(s.passingCpoe, 3);
  $('puntAttempts' + side).value = fmtNum(s.puntAttempts, 2);
  $('sacksSuffered' + side).value = fmtNum(s.sacksSuffered, 2);
  $('defQbHits' + side).value = fmtNum(s.defQbHits, 2);
}

/* ---------------------------- team composite (Team Strength Index) + recalc ---------------------------- */
// Weight defaults for every one of these (see the "w<Key>" inputs in the Advanced panel) are set
// directly from real correlation-with-win magnitudes measured across 2021-2024
// (nfl_game_predictor_pipeline.py, Documents\Python files) -- not hand-picked. PassingCpoe,
// PuntAttempts, SacksSuffered, and DefQbHits are the four genuinely new, non-redundant signals
// that sweep surfaced (SacksSuffered was already being fetched from nflverse but had never
// actually been wired into the model or the UI until now).
const TSI_KEYS = ['EpaDiff', 'PointsFor', 'PointsAgainst', 'TurnoverMargin', 'OffPassEpa', 'DefEpaAllowed',
  'YardsDiff', 'OffRushEpa', 'OffRushYards', 'DefRushYards', 'OffTotalYards', 'DefTotalYards', 'DefPassYards', 'OffPassYards',
  'PassingCpoe', 'PuntAttempts', 'SacksSuffered', 'DefQbHits'];

// Returns { total, contributions } -- contributions holds each term's actual weighted
// contribution (weight * z-score) to this team's TSI, keyed the same as the weights object.
// This is exactly what the "+/- score" badge next to each stat displays (renderContribBadges,
// same convention as the baseball model), computed once here so the UI can never drift out of
// sync with the real math.
function compositeTSI(side, w, base) {
  const g = function (key) { return val(key + side); };
  const zEpaDiff = z(g('epaDiff'), base.epaDiffMean, base.epaDiffSd);
  const zPointsFor = z(g('pointsFor'), base.pointsForMean, base.pointsForSd);
  const zPointsAgainst = -z(g('pointsAgainst'), base.pointsAgainstMean, base.pointsAgainstSd);
  const zTurnoverMargin = z(g('turnoverMargin'), 0, base.turnoverMarginSd);
  const zOffPassEpa = z(g('offPassEpa'), base.offPassEpaMean, base.offPassEpaSd);
  const zDefEpaAllowed = -z(g('defEpaAllowed'), base.defEpaAllowedMean, base.defEpaAllowedSd);
  const zYardsDiff = z(g('yardsDiff'), base.yardsDiffMean, base.yardsDiffSd);
  const zOffRushEpa = z(g('offRushEpa'), base.offRushEpaMean, base.offRushEpaSd);
  const zOffRushYards = z(g('offRushYards'), base.offRushYardsMean, base.offRushYardsSd);
  const zDefRushYards = -z(g('defRushYards'), base.defRushYardsMean, base.defRushYardsSd);
  const zOffTotalYards = z(g('offTotalYards'), base.offTotalYardsMean, base.offTotalYardsSd);
  const zDefTotalYards = -z(g('defTotalYards'), base.defTotalYardsMean, base.defTotalYardsSd);
  const zDefPassYards = -z(g('defPassYards'), base.defPassYardsMean, base.defPassYardsSd);
  const zOffPassYards = z(g('offPassYards'), base.offPassYardsMean, base.offPassYardsSd);
  const zPassingCpoe = z(g('passingCpoe'), base.passingCpoeMean, base.passingCpoeSd);
  const zPuntAttempts = -z(g('puntAttempts'), base.puntAttemptsMean, base.puntAttemptsSd); // more punts = worse offense
  const zSacksSuffered = -z(g('sacksSuffered'), base.sacksSufferedMean, base.sacksSufferedSd);
  const zDefQbHits = z(g('defQbHits'), base.defQbHitsMean, base.defQbHitsSd);

  const contributions = {
    EpaDiff: w.EpaDiff * zEpaDiff,
    PointsFor: w.PointsFor * zPointsFor,
    PointsAgainst: w.PointsAgainst * zPointsAgainst,
    TurnoverMargin: w.TurnoverMargin * zTurnoverMargin,
    OffPassEpa: w.OffPassEpa * zOffPassEpa,
    DefEpaAllowed: w.DefEpaAllowed * zDefEpaAllowed,
    YardsDiff: w.YardsDiff * zYardsDiff,
    OffRushEpa: w.OffRushEpa * zOffRushEpa,
    OffRushYards: w.OffRushYards * zOffRushYards,
    DefRushYards: w.DefRushYards * zDefRushYards,
    OffTotalYards: w.OffTotalYards * zOffTotalYards,
    DefTotalYards: w.DefTotalYards * zDefTotalYards,
    DefPassYards: w.DefPassYards * zDefPassYards,
    OffPassYards: w.OffPassYards * zOffPassYards,
    PassingCpoe: w.PassingCpoe * zPassingCpoe,
    PuntAttempts: w.PuntAttempts * zPuntAttempts,
    SacksSuffered: w.SacksSuffered * zSacksSuffered,
    DefQbHits: w.DefQbHits * zDefQbHits
  };
  let total = 0;
  Object.keys(contributions).forEach(function (k) { total += contributions[k]; });
  return { total: total, contributions: contributions };
}

// Same +/- badge convention as the baseball model: green (points up) when a stat is pulling
// this team's score up, red when it's dragging it down -- a glance tells you both direction
// and rough size, on a scale consistent with the rest of the app.
function paintContribBadge(id, value) {
  const el = document.getElementById(id);
  if (!el) return;
  if (value === null || value === undefined || isNaN(value)) {
    el.textContent = '';
    el.className = 'stat-contrib';
    return;
  }
  const pts = value * 100;
  el.textContent = (pts >= 0 ? '+' : '') + pts.toFixed(2);
  el.className = 'stat-contrib ' + (pts >= 0 ? 'pl-pos' : 'pl-neg');
}
function renderContribBadges(side, c) {
  paintContribBadge('contribEpaDiff' + side, c.EpaDiff);
  paintContribBadge('contribPointsFor' + side, c.PointsFor);
  paintContribBadge('contribPointsAgainst' + side, c.PointsAgainst);
  paintContribBadge('contribTurnoverMargin' + side, c.TurnoverMargin);
  paintContribBadge('contribOffPassEpa' + side, c.OffPassEpa);
  paintContribBadge('contribDefEpaAllowed' + side, c.DefEpaAllowed);
  paintContribBadge('contribYardsDiff' + side, c.YardsDiff);
  paintContribBadge('contribOffRushEpa' + side, c.OffRushEpa);
  paintContribBadge('contribOffRushYards' + side, c.OffRushYards);
  paintContribBadge('contribDefRushYards' + side, c.DefRushYards);
  paintContribBadge('contribOffTotalYards' + side, c.OffTotalYards);
  paintContribBadge('contribDefTotalYards' + side, c.DefTotalYards);
  paintContribBadge('contribDefPassYards' + side, c.DefPassYards);
  paintContribBadge('contribOffPassYards' + side, c.OffPassYards);
  paintContribBadge('contribPassingCpoe' + side, c.PassingCpoe);
  paintContribBadge('contribPuntAttempts' + side, c.PuntAttempts);
  paintContribBadge('contribSacksSuffered' + side, c.SacksSuffered);
  paintContribBadge('contribDefQbHits' + side, c.DefQbHits);
}

function recalc() {
  const nameA = txt('teamAName') || 'Team A', nameB = txt('teamBName') || 'Team B';
  $('cardATitle').textContent = nameA + ' — ' + (lastFetchedSeason.A ? lastFetchedSeason.A + ' ' : '') + 'Season Stats';
  $('cardBTitle').textContent = nameB + ' — ' + (lastFetchedSeason.B ? lastFetchedSeason.B + ' ' : '') + 'Season Stats';
  $('resATitle').textContent = nameA;
  $('resBTitle').textContent = nameB;
  $('logSideOptA').textContent = nameA;
  $('logSideOptB').textContent = nameB;

  const w = weights('w', TSI_KEYS);
  const base = {};
  ['epaDiffMean', 'epaDiffSd', 'pointsForMean', 'pointsForSd', 'pointsAgainstMean', 'pointsAgainstSd', 'turnoverMarginSd',
    'offPassEpaMean', 'offPassEpaSd', 'defEpaAllowedMean', 'defEpaAllowedSd', 'yardsDiffMean', 'yardsDiffSd',
    'offRushEpaMean', 'offRushEpaSd', 'offRushYardsMean', 'offRushYardsSd', 'defRushYardsMean', 'defRushYardsSd',
    'offTotalYardsMean', 'offTotalYardsSd', 'defTotalYardsMean', 'defTotalYardsSd', 'defPassYardsMean', 'defPassYardsSd',
    'offPassYardsMean', 'offPassYardsSd', 'passingCpoeMean', 'passingCpoeSd', 'puntAttemptsMean', 'puntAttemptsSd',
    'sacksSufferedMean', 'sacksSufferedSd', 'defQbHitsMean', 'defQbHitsSd'].forEach(function (k) { base[k] = val(k); });
  const scale = val('scale');

  const resultA = compositeTSI('A', w, base);
  const resultB = compositeTSI('B', w, base);
  const impliedA = logistic(resultA.total, scale), impliedB = logistic(resultB.total, scale);
  const modelA = log5(impliedA, impliedB), modelB = 1 - modelA;
  renderContribBadges('A', resultA.contributions);
  renderContribBadges('B', resultB.contributions);

  const priceACents = val('priceA');
  let priceBCents = val('priceB');
  if (isNaN(priceBCents)) priceBCents = 100 - priceACents;
  const rawA = priceACents / 100, rawB = priceBCents / 100;
  const overround = rawA + rawB;
  const marketA = overround > 0 ? rawA / overround : 0.5;
  const marketB = 1 - marketA;

  $('modelAVal').textContent = fmtPct(modelA); $('modelBVal').textContent = fmtPct(modelB);
  $('marketAVal').textContent = fmtPct(marketA); $('marketBVal').textContent = fmtPct(marketB);
  $('modelABar').style.width = (modelA * 100) + '%'; $('modelBBar').style.width = (modelB * 100) + '%';
  $('marketABar').style.width = (marketA * 100) + '%'; $('marketBBar').style.width = (marketB * 100) + '%';

  // Net of Kalshi's fee: model vs. what a contract actually costs, so the banner only fires on bets
  // that are still +EV after paying the fee.
  const edgeA = modelA - effectivePrice(rawA), edgeB = modelB - effectivePrice(rawB);
  const threshold = val('edgeThreshold') / 100;
  const kellyFrac = val('kellyFrac'), bankroll = val('bankroll');

  const banner = $('recBanner'), recMain = $('recMain'), recEdgeVal = $('recEdgeVal');
  const edgeVal = $('edgeVal'), evVal = $('evVal'), evSub = $('evSub'), kellyVal = $('kellyVal'), kellySub = $('kellySub');

  let side, edge, price, model, name;
  if (edgeA >= edgeB) { side = 'A'; edge = edgeA; price = rawA; model = modelA; name = nameA; }
  else { side = 'B'; edge = edgeB; price = rawB; model = modelB; name = nameB; }

  edgeVal.textContent = fmtPts(edge);
  const ev = model - effectivePrice(price);
  evVal.textContent = (ev >= 0 ? '+$' : '-$') + Math.abs(ev).toFixed(3);
  evSub.textContent = 'per contract on ' + name + ' (after ' + (feePerContract(price) * 100).toFixed(1) + '¢ fee)';

  let stakeFrac = 0;
  if (edge >= threshold) {
    banner.className = 'rec-banner pos';
    recMain.textContent = 'Buy ' + name + ' Yes';
    recEdgeVal.textContent = fmtPts(edge);
    stakeFrac = kellyFraction(model, effectivePrice(price)) * kellyFrac;
    kellyVal.textContent = (stakeFrac * 100).toFixed(1) + '%';
    kellySub.textContent = '≈ $' + (stakeFrac * bankroll).toFixed(2) + ' of bankroll (fractional Kelly)';
  } else if (edge <= -threshold) {
    banner.className = 'rec-banner neg';
    recMain.textContent = 'No trade — market looks ahead of the model';
    recEdgeVal.textContent = fmtPts(edge);
    kellyVal.textContent = '$0.00'; kellySub.textContent = 'no positive-EV side found above threshold';
  } else {
    banner.className = 'rec-banner';
    recMain.textContent = 'Pass — edge below threshold';
    recEdgeVal.textContent = fmtPts(edge);
    kellyVal.textContent = '$0.00'; kellySub.textContent = 'edge too small to act on';
  }

  lastCalc = {
    nameA: nameA, nameB: nameB, side: side, edge: edge, price: price, model: model, stakeFrac: stakeFrac, bankroll: bankroll,
    modelA: modelA, modelB: modelB, marketA: marketA, marketB: marketB, rawA: rawA, rawB: rawB
  };
  TSI_KEYS.forEach(function (k) {
    const inputKey = k.charAt(0).toLowerCase() + k.slice(1);
    lastCalc[inputKey + 'A'] = val(inputKey + 'A');
    lastCalc[inputKey + 'B'] = val(inputKey + 'B');
  });
}

/* ---------------------------- Trade log (identical pattern to the baseball model) ---------------------------- */
const LOG_KEY = 'kalshiNflTradeLog';
function loadLog() { try { return JSON.parse(localStorage.getItem(LOG_KEY)) || []; } catch (e) { return []; } }
function saveLog(entries) { localStorage.setItem(LOG_KEY, JSON.stringify(entries)); }

function logCurrentTrade() {
  if (!lastCalc) { alert('Fetch both teams\' data first so there\'s a calculated price and edge to log.'); return; }
  const betInput = $('betAmount');
  const stake = parseFloat(betInput.value);
  if (!stake || stake <= 0) { alert('Enter how much you\'re wagering first.'); return; }

  // "Auto" (blank) uses whichever side the model's edge favored, same as before. Picking Team A
  // or Team B explicitly logs THAT side's own numbers instead -- for betting straight up on a
  // specific team regardless of which side the model likes better.
  const override = $('logSideOverride').value;
  const loggedSide = override || lastCalc.side;
  const loggedModel = loggedSide === 'A' ? lastCalc.modelA : lastCalc.modelB;
  const loggedMarket = loggedSide === 'A' ? lastCalc.marketA : lastCalc.marketB;
  const loggedPrice = loggedSide === 'A' ? lastCalc.rawA : lastCalc.rawB;
  const loggedName = loggedSide === 'A' ? lastCalc.nameA : lastCalc.nameB;

  const entries = loadLog();
  entries.push({
    id: Date.now(), date: new Date().toISOString().slice(0, 10),
    matchup: lastCalc.nameA + ' vs ' + lastCalc.nameB,
    side: loggedName,
    price: loggedPrice, model: loggedModel, edge: loggedModel - loggedMarket,
    stakeDollars: stake, result: 'pending'
  });
  saveLog(entries);
  betInput.value = '';
  $('logSideOverride').value = ''; // reset to Auto so it doesn't carry over to the next matchup
  renderLog();
}

// A spread bet has no model prediction to pull from (compositeTSI only estimates win
// probability, not a point margin), so this is entered by hand rather than auto-filled from
// lastCalc like the moneyline flow above. Convention: spreadLine is signed FROM the logged
// team's own perspective -- positive means they're getting points (the underdog side, e.g.
// "Bears +7.5" covers as long as they lose by 7 or less, or win outright), negative means
// they're giving points (the favorite, e.g. "Vikings -7.5" only covers by winning by more than
// 7.5) -- same sign convention sportsbooks use next to the favorite/underdog.
function logSpreadTrade() {
  const nameA = txt('teamAName'), nameB = txt('teamBName');
  if (!nameA || !nameB) { alert('Enter or fetch both teams first.'); return; }
  const side = $('spreadTeamSide').value;
  const line = parseFloat($('spreadLine').value);
  const priceCents = parseFloat($('spreadPrice').value);
  const betInput = $('betAmount');
  const stake = parseFloat(betInput.value);
  if (isNaN(line)) { alert('Enter the spread line (e.g. 7.5 for getting points, -7.5 for giving them).'); return; }
  if (!priceCents || priceCents <= 0 || priceCents >= 100) { alert('Enter a price between 1 and 99 cents.'); return; }
  if (!stake || stake <= 0) { alert('Enter how much you\'re wagering first.'); return; }

  const entries = loadLog();
  entries.push({
    id: Date.now(), date: new Date().toISOString().slice(0, 10),
    matchup: nameA + ' vs ' + nameB,
    side: side === 'A' ? nameA : nameB,
    betType: 'spread', spreadLine: line,
    price: priceCents / 100, stakeDollars: stake, result: 'pending'
  });
  saveLog(entries);
  betInput.value = ''; $('spreadLine').value = ''; $('spreadPrice').value = '';
  renderLog();
}

function exportLog() {
  const blob = new Blob([JSON.stringify(loadLog(), null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = 'kalshi-nfl-trade-log-' + new Date().toISOString().slice(0, 10) + '.json';
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
function importLog(event) {
  const file = event.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = function () {
    try {
      const imported = JSON.parse(reader.result);
      if (!Array.isArray(imported)) throw new Error('not an array');
      const existing = loadLog();
      const existingIds = new Set(existing.map(function (e) { return e.id; }));
      saveLog(existing.concat(imported.filter(function (e) { return !existingIds.has(e.id); })));
      renderLog();
      alert('Imported ' + imported.length + ' entries (merged; duplicates skipped).');
    } catch (err) { alert('Could not read that file as a trade log export.'); }
  };
  reader.readAsText(file);
  event.target.value = '';
}
// Looks up whether one logged trade's game has actually been played yet, and if so how it
// settles -- ESPN's scoreboard reports each competitor by the same full team display name
// ("Seattle Seahawks") already stored in matchup/side, so no abbreviation lookup is needed, just
// a direct string match. Searches a +/-3 day window around the date the trade was LOGGED (not
// necessarily game day itself -- a trade logged the day before kickoff is common) rather than
// requiring an exact date or NFL week number.
//
// Moneyline entries settle on the competitor's own `winner` flag, same as before. Spread entries
// (betType === 'spread') instead pull both final scores and check whether the logged team's own
// margin clears their spreadLine (see logSpreadTrade's comment for the sign convention) -- an
// exact push (only possible on a whole-number line, never a half-point one) settles as 'push'
// rather than win/loss, since no side actually covered.
async function fetchGameResultForTrade(entry) {
  const names = entry.matchup.split(' vs ');
  if (names.length !== 2) return null;
  const logged = new Date(entry.date + 'T00:00:00Z');
  if (isNaN(logged.getTime())) return null;
  const fmt = function (d) { return d.toISOString().slice(0, 10).replace(/-/g, ''); };

  // ESPN's scoreboard dates=RANGE syntax (dates=YYYYMMDD-YYYYMMDD) has stopped being accepted --
  // confirmed live: every hyphenated range now 400s, even a "range" of one day to itself, while
  // a single dates=YYYYMMDD still works fine. So this checks each day in the +/-3 day window
  // individually instead of the one range query this used to be.
  for (let offset = -3; offset <= 3; offset++) {
    const day = new Date(logged); day.setUTCDate(day.getUTCDate() + offset);
    let data;
    try {
      data = await espnGet('/scoreboard?dates=' + fmt(day));
    } catch (err) {
      continue; // this day's query failed -- keep trying the rest of the window
    }
    const events = data.events || [];
    for (const e of events) {
      const comp = e.competitions && e.competitions[0];
      if (!comp || !comp.competitors) continue;
      const teamNames = comp.competitors.map(function (c) { return c.team.displayName; });
      if (!names.every(function (n) { return teamNames.indexOf(n) !== -1; })) continue;
      const completed = comp.status && comp.status.type && comp.status.type.completed;
      if (!completed) return 'pending'; // found the right game, just not final yet
      const sideTeam = comp.competitors.find(function (c) { return c.team.displayName === entry.side; });
      const oppTeam = comp.competitors.find(function (c) { return c.team.displayName !== entry.side; });
      if (!sideTeam || !oppTeam) return null;

      if (entry.betType === 'spread') {
        const sideScore = parseFloat(sideTeam.score), oppScore = parseFloat(oppTeam.score);
        if (isNaN(sideScore) || isNaN(oppScore)) return null;
        const covered = (sideScore - oppScore) + entry.spreadLine;
        if (covered > 0) return 'win';
        if (covered < 0) return 'loss';
        return 'push';
      }
      return sideTeam.winner ? 'win' : 'loss';
    }
  }
  return null; // no game between these two teams found anywhere in the window -- wrong/missing date, most likely
}

async function fetchTradeResults() {
  const status = $('fetchResultsStatus');
  const entries = loadLog();
  const pending = entries.filter(function (e) { return e.result === 'pending'; });
  if (!pending.length) { status.textContent = 'No pending trades to check.'; return; }

  status.textContent = 'Checking ' + pending.length + ' pending trade' + (pending.length === 1 ? '' : 's') + '…';
  let updated = 0, notFinal = 0, notFound = 0;
  for (const entry of pending) {
    try {
      const result = await fetchGameResultForTrade(entry);
      if (result === 'win' || result === 'loss' || result === 'push') { entry.result = result; updated++; }
      else if (result === 'pending') notFinal++;
      else notFound++;
    } catch (err) {
      notFound++;
    }
  }
  saveLog(entries);
  renderLog();
  status.textContent = '✓ Settled ' + updated + ' trade' + (updated === 1 ? '' : 's') +
    (notFinal ? ' · ' + notFinal + ' game' + (notFinal === 1 ? '' : 's') + ' not final yet' : '') +
    (notFound ? ' · ' + notFound + ' not found (check the matchup/date match a real game)' : '') + '.';
}

function setTradeResult(id, result) {
  const entries = loadLog();
  const e = entries.find(function (x) { return x.id === id; });
  if (e) e.result = result;
  saveLog(entries); renderLog();
}
function deleteTrade(id) { saveLog(loadLog().filter(function (x) { return x.id !== id; })); renderLog(); }
function tradePLBeforeFee(entry) {
  if (entry.result === 'win') return entry.stakeDollars * (1 - entry.price) / entry.price;
  if (entry.result === 'loss') return -entry.stakeDollars;
  if (entry.result === 'cashout') return (entry.cashOutAmount === undefined || entry.cashOutAmount === null || isNaN(entry.cashOutAmount)) ? null : entry.cashOutAmount - entry.stakeDollars; // sold before settlement
  if (entry.result === 'push') return 0; // stake refunded -- no side covered, no gain or loss
  return null;
}
// Kalshi's trading fee, charged when the order fills (win or lose, so it applies to every logged
// trade -- including ones logged before this was added): 0.07 x contracts x price x (1 - price),
// rounded UP to the next hundredth of a cent (matches the fees on Kalshi's realized P&L export). Max ~1.75c per contract at 50c. Some Kalshi markets use a different
// rate -- an entry can carry its own `fee` to override this.
const KALSHI_FEE_RATE = 0.07;
function kalshiTradeFee(entry) {
  if (entry.fee !== undefined && entry.fee !== null && !isNaN(entry.fee)) return entry.fee;
  if (!entry.price || entry.price <= 0 || entry.price >= 1 || !entry.stakeDollars) return 0;
  const contracts = entry.stakeDollars / entry.price;
  return Math.ceil(KALSHI_FEE_RATE * contracts * entry.price * (1 - entry.price) * 10000 - 1e-6) / 10000;
}
function tradePL(entry) {
  const pl = tradePLBeforeFee(entry);
  return pl === null ? null : pl - kalshiTradeFee(entry);
}

function renderLog() {
  const entries = loadLog();
  const tbody = $('logTbody');
  tbody.innerHTML = '';
  let totalPL = 0, settled = 0, wins = 0, totalFees = 0;
  entries.slice().reverse().forEach(function (e) {
    const pl = tradePL(e);
    const fee = kalshiTradeFee(e);
    totalFees += fee;
    const toWin = e.stakeDollars * (1 - e.price) / e.price - fee; // net of the Kalshi fee
    if (pl !== null) { settled++; if (e.result === 'win' || (e.result === 'cashout' && pl > 0)) wins++; totalPL += pl; }
    // Spread entries have no model prediction to show (compositeTSI only estimates win
    // probability, not a point margin) -- Model % blanks out and the Edge column shows the
    // logged spread line instead, same sign convention logSpreadTrade uses (+ = getting points).
    const isSpread = e.betType === 'spread';
    const modelCell = isSpread || e.model == null ? '—' : fmtNum(e.model * 100, 1) + '%'; // imported Kalshi fills may have no model %
    const edgeCell = isSpread
      ? (e.spreadLine >= 0 ? '+' : '') + e.spreadLine.toFixed(1) + ' spread'
      : e.edge == null ? '—' : (e.edge >= 0 ? '+' : '') + (e.edge * 100).toFixed(1) + ' pts';
    const tr = document.createElement('tr');
    tr.innerHTML =
      '<td>' + e.date + '</td><td>' + e.matchup + '</td><td>' + e.side + '</td>' +
      '<td>' + Math.round(e.price * 100) + '¢</td><td>' + modelCell + '</td>' +
      '<td>' + edgeCell + '</td>' +
      '<td>$' + e.stakeDollars.toFixed(2) + '</td><td>+$' + toWin.toFixed(2) + '</td><td></td><td></td><td></td>';
    const select = document.createElement('select');
    [['pending', 'pending'], ['win', 'win'], ['loss', 'loss'], ['push', 'push']].forEach(function (opt) {
      const o = document.createElement('option'); o.value = opt[0]; o.textContent = opt[1];
      if (opt[0] === e.result) o.selected = true; select.appendChild(o);
    });
    // Imported Kalshi fills can be positions sold before the game ended.
    if (e.result === 'cashout') { const o = document.createElement('option'); o.value = 'cashout'; o.textContent = 'sold early $' + (e.cashOutAmount || 0).toFixed(2); o.selected = true; select.appendChild(o); }
    select.addEventListener('change', function () { setTradeResult(e.id, select.value); });
    tr.children[8].appendChild(select);
    const plTd = tr.children[9];
    if (pl !== null) {
      plTd.textContent = e.result === 'push' ? '-$' + Math.abs(pl).toFixed(2) + ' (push — fee only)' : (pl > 0 ? '+$' : '-$') + Math.abs(pl).toFixed(2);
      plTd.className = pl > 0 ? 'pos-val' : (pl < 0 ? 'neg-val' : '');
    } else plTd.textContent = '—';
    const delBtn = document.createElement('button');
    delBtn.type = 'button'; delBtn.className = 'btn'; delBtn.textContent = '✕';
    delBtn.addEventListener('click', function () { deleteTrade(e.id); });
    tr.children[10].appendChild(delBtn);
    tbody.appendChild(tr);
  });
  const summary = $('logSummary');
  if (!entries.length) { summary.textContent = 'No trades logged yet.'; }
  else {
    const winRate = settled > 0 ? (wins / settled * 100).toFixed(0) + '%' : '—';
    summary.innerHTML = entries.length + ' logged &middot; ' + settled + ' settled &middot; win rate ' + winRate +
      ' &middot; total P/L <span class="' + (totalPL >= 0 ? 'pos-val' : 'neg-val') + '">' +
      (totalPL >= 0 ? '+$' : '-$') + Math.abs(totalPL).toFixed(2) + '</span> (after $' + totalFees.toFixed(2) + ' in Kalshi fees) &middot; stored locally in this browser only';
  }
  renderAveragePricePanel(entries);
}

/* ---------------------------- Matchup data & analysis (identical pattern to baseball) ---------------------------- */
const MATCHUP_DATA_KEY = 'kalshiNflMatchupData';
const TRACKED_STATS = TSI_KEYS.map(function (k) {
  const key = k.charAt(0).toLowerCase() + k.slice(1);
  const lowerIsBetter = k === 'PointsAgainst' || k === 'DefEpaAllowed' || k === 'DefRushYards' || k === 'DefTotalYards' || k === 'DefPassYards' ||
    k === 'PuntAttempts' || k === 'SacksSuffered';
  return { key: key, label: k.replace(/([A-Z])/g, ' $1').trim(), higherBetter: !lowerIsBetter };
}).concat([{ key: 'model', label: 'Model probability', higherBetter: true }, { key: 'market', label: 'Market probability', higherBetter: true }]);

function loadMatchupData() { try { return JSON.parse(localStorage.getItem(MATCHUP_DATA_KEY)) || []; } catch (e) { return []; } }
function saveMatchupData(entries) { localStorage.setItem(MATCHUP_DATA_KEY, JSON.stringify(entries)); }

function recordMatchup() {
  if (!lastCalc) { alert('Fetch both teams\' data first so there\'s a matchup to record.'); return; }
  const entries = loadMatchupData();
  const today = new Date().toISOString().slice(0, 10);
  const alreadyRecorded = entries.some(function (e) {
    return e.date === today && ((e.nameA === lastCalc.nameA && e.nameB === lastCalc.nameB) || (e.nameA === lastCalc.nameB && e.nameB === lastCalc.nameA));
  });
  if (alreadyRecorded && !confirm(lastCalc.nameA + ' vs ' + lastCalc.nameB + ' was already recorded today. Record it again anyway?')) return;
  const entry = { id: Date.now(), date: today, nameA: lastCalc.nameA, nameB: lastCalc.nameB, recSide: lastCalc.side, edgePts: lastCalc.edge * 100, modelA: lastCalc.modelA, modelB: lastCalc.modelB, marketA: lastCalc.marketA, marketB: lastCalc.marketB, result: 'pending' };
  TSI_KEYS.forEach(function (k) {
    const inputKey = k.charAt(0).toLowerCase() + k.slice(1);
    entry[inputKey + 'A'] = lastCalc[inputKey + 'A']; entry[inputKey + 'B'] = lastCalc[inputKey + 'B'];
  });
  entries.push(entry);
  saveMatchupData(entries);
  renderMatchupData();
}
function exportMatchupData() {
  const blob = new Blob([JSON.stringify(loadMatchupData(), null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = 'kalshi-nfl-matchup-data-' + new Date().toISOString().slice(0, 10) + '.json';
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
function importMatchupData(event) {
  const file = event.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = function () {
    try {
      const imported = JSON.parse(reader.result);
      if (!Array.isArray(imported)) throw new Error('not an array');
      const existing = loadMatchupData();
      const existingIds = new Set(existing.map(function (e) { return e.id; }));
      saveMatchupData(existing.concat(imported.filter(function (e) { return !existingIds.has(e.id); })));
      renderMatchupData();
      alert('Imported ' + imported.length + ' entries (merged; duplicates skipped).');
    } catch (err) { alert('Could not read that file as a matchup data export.'); }
  };
  reader.readAsText(file);
  event.target.value = '';
}
function setMatchupResult(id, result) {
  const entries = loadMatchupData();
  const e = entries.find(function (x) { return x.id === id; });
  if (e) e.result = result;
  saveMatchupData(entries); renderMatchupData();
}
function deleteMatchup(id) { saveMatchupData(loadMatchupData().filter(function (x) { return x.id !== id; })); renderMatchupData(); }

// Looks up the head-to-head game between two teams on a specific date via ESPN's scoreboard,
// and returns the winning team's abbreviation once it's final, or null if not finished yet.
async function fetchMatchupResultEspn(teamAAbbr, teamBAbbr, date) {
  const yyyymmdd = date.replace(/-/g, '');
  const data = await espnGet('/scoreboard?dates=' + yyyymmdd);
  for (const event of (data.events || [])) {
    const comp = event.competitions && event.competitions[0];
    if (!comp) continue;
    const competitors = comp.competitors || [];
    const abbrs = competitors.map(function (c) { return c.team.abbreviation; });
    if (abbrs.indexOf(teamAAbbr) === -1 || abbrs.indexOf(teamBAbbr) === -1) continue;
    if (!comp.status || comp.status.type.name !== 'STATUS_FINAL') return null;
    const winner = competitors.find(function (c) { return c.winner; });
    return winner ? winner.team.abbreviation : null;
  }
  return null;
}
async function refreshMatchupResults() {
  const btn = $('refreshMatchupBtn');
  const status = $('refreshMatchupStatus');
  const entries = loadMatchupData();
  const pending = entries.filter(function (e) { return e.result === 'pending'; });
  if (!pending.length) { status.textContent = 'No pending matchups to check.'; return; }
  btn.disabled = true;
  let updated = 0, stillPending = 0, unresolved = 0;
  try {
    const teams = await getNflTeams();
    for (let i = 0; i < pending.length; i++) {
      const e = pending[i];
      status.textContent = 'Checking ' + (i + 1) + ' of ' + pending.length + ' pending matchup(s) — ' + e.nameA + ' vs ' + e.nameB + '…';
      const teamA = findTeam(e.nameA, teams), teamB = findTeam(e.nameB, teams);
      if (!teamA || !teamB) { unresolved++; continue; }
      try {
        const winnerAbbr = await fetchMatchupResultEspn(teamA.abbreviation, teamB.abbreviation, e.date);
        if (winnerAbbr === null) { stillPending++; continue; }
        e.result = (winnerAbbr === teamA.abbreviation) ? 'A' : 'B';
        updated++;
      } catch (err) { stillPending++; }
    }
    saveMatchupData(entries);
    renderMatchupData();
    status.textContent = '✓ Checked ' + pending.length + ' pending matchup(s) — ' + updated + ' updated' +
      (stillPending ? ', ' + stillPending + ' still not final' : '') + (unresolved ? ', ' + unresolved + ' team name(s) not matched' : '') + '.';
  } catch (err) {
    status.textContent = 'Fetch failed: ' + err.message;
  } finally { btn.disabled = false; }
}

function fmtEdgePts(x) { return (x >= 0 ? '+' : '') + x.toFixed(1) + ' pts'; }
function computeRecommendationPerf(entries) {
  const settled = entries.filter(function (e) { return (e.result === 'A' || e.result === 'B') && e.recSide && e.edgePts !== undefined && e.edgePts !== null && !isNaN(e.edgePts); });
  const wins = [], losses = [];
  settled.forEach(function (e) { (e.recSide === e.result ? wins : losses).push(e.edgePts); });
  const avg = function (arr) { return arr.length ? arr.reduce(function (a, b) { return a + b; }, 0) / arr.length : null; };
  return { total: settled.length, winCount: wins.length, lossCount: losses.length, winRate: settled.length ? (wins.length / settled.length) * 100 : null, avgEdgeWin: avg(wins), avgEdgeLoss: avg(losses) };
}
function renderRecommendationPerf() {
  const perf = computeRecommendationPerf(loadMatchupData());
  $('recWinRateVal').textContent = perf.winRate !== null ? perf.winRate.toFixed(1) + '%' : '—';
  $('recWinRateSub').textContent = perf.total + ' settled recommendation' + (perf.total === 1 ? '' : 's');
  $('avgEdgeWinVal').textContent = perf.avgEdgeWin !== null ? fmtEdgePts(perf.avgEdgeWin) : '—';
  $('avgEdgeWinSub').textContent = perf.winCount + ' win' + (perf.winCount === 1 ? '' : 's');
  $('avgEdgeLossVal').textContent = perf.avgEdgeLoss !== null ? fmtEdgePts(perf.avgEdgeLoss) : '—';
  $('avgEdgeLossSub').textContent = perf.lossCount + ' loss' + (perf.lossCount === 1 ? '' : 'es');
  renderNeededWinRates(loadMatchupData());
}
function computeStatAccuracy(entries) {
  const settled = entries.filter(function (e) { return e.result === 'A' || e.result === 'B'; }).slice().sort(function (a, b) { return a.id - b.id; });
  return TRACKED_STATS.map(function (stat) {
    let correct = 0, total = 0;
    settled.forEach(function (e) {
      const a = e[stat.key + 'A'], b = e[stat.key + 'B'];
      if (a === null || a === undefined || isNaN(a) || b === null || b === undefined || isNaN(b) || a === b) return;
      const prediction = (a > b) === stat.higherBetter ? 'A' : 'B';
      total++; if (prediction === e.result) correct++;
    });
    return { label: stat.label, correct: correct, total: total };
  });
}
function renderStatAccuracy() {
  const stats = computeStatAccuracy(loadMatchupData());
  const tbody = $('statAccuracyTbody');
  tbody.innerHTML = '';
  stats.forEach(function (s) {
    const acc = s.total > 0 ? ((s.correct / s.total) * 100).toFixed(1) + '%' : '—';
    const tr = document.createElement('tr');
    tr.innerHTML = '<td>' + s.label + '</td><td>' + acc + '</td><td>' + s.total + '</td>';
    tbody.appendChild(tr);
  });
}
function renderMatchupData() {
  const entries = loadMatchupData();
  const tbody = $('matchupDataTbody');
  tbody.innerHTML = '';
  entries.slice().reverse().forEach(function (e) {
    const modelPick = e.modelA >= e.modelB ? e.nameA : e.nameB;
    const marketPick = e.marketA >= e.marketB ? e.nameA : e.nameB;
    const tr = document.createElement('tr');
    tr.innerHTML = '<td>' + e.date + '</td><td>' + e.nameA + ' vs ' + e.nameB + '</td><td>' + modelPick + '</td><td>' + marketPick + '</td><td></td><td></td>';
    const select = document.createElement('select');
    [['pending', 'pending'], ['A', e.nameA + ' won'], ['B', e.nameB + ' won']].forEach(function (opt) {
      const o = document.createElement('option'); o.value = opt[0]; o.textContent = opt[1];
      if (opt[0] === e.result) o.selected = true; select.appendChild(o);
    });
    select.addEventListener('change', function () { setMatchupResult(e.id, select.value); });
    tr.children[4].appendChild(select);
    const delBtn = document.createElement('button');
    delBtn.type = 'button'; delBtn.className = 'btn'; delBtn.textContent = '✕';
    delBtn.addEventListener('click', function () { deleteMatchup(e.id); });
    tr.children[5].appendChild(delBtn);
    tbody.appendChild(tr);
  });
  const settledCount = entries.filter(function (e) { return e.result !== 'pending'; }).length;
  $('matchupDataSummary').textContent = entries.length === 0 ? 'No matchups recorded yet.' :
    entries.length + ' recorded · ' + settledCount + ' settled · stored locally in this browser only';
  renderRecommendationPerf();
  renderStatAccuracy();
}

/* ---------------------------- Clear All Data (hold-to-confirm, same pattern as baseball) ---------------------------- */
const HOLD_MS = 1400;
let holdRAF = null, holdStartTime = null;
function openClearDataModal() { $('clearDataModal').classList.remove('hidden'); }
function closeClearDataModal() { $('clearDataModal').classList.add('hidden'); cancelHold(); }
function cancelHold() {
  if (holdRAF !== null) { cancelAnimationFrame(holdRAF); holdRAF = null; }
  holdStartTime = null;
  const fill = $('holdFill'); if (fill) fill.style.width = '0%';
}
function startHold() {
  const fill = $('holdFill');
  holdStartTime = performance.now();
  function tick(now) {
    const pct = Math.min(100, ((now - holdStartTime) / HOLD_MS) * 100);
    fill.style.width = pct + '%';
    if (pct >= 100) { holdRAF = null; clearAllData(); return; }
    holdRAF = requestAnimationFrame(tick);
  }
  holdRAF = requestAnimationFrame(tick);
}
function clearAllData() {
  localStorage.removeItem(LOG_KEY);
  localStorage.removeItem(MATCHUP_DATA_KEY);
  renderLog(); renderMatchupData();
  closeClearDataModal();
}
(function () {
  const btn = $('holdDeleteBtn');
  btn.addEventListener('pointerdown', function (e) { e.preventDefault(); startHold(); });
  btn.addEventListener('pointerup', cancelHold);
  btn.addEventListener('pointerleave', cancelHold);
  btn.addEventListener('pointercancel', cancelHold);
  window.addEventListener('blur', cancelHold);
})();

/* ---------------------------- init ---------------------------- */
document.getElementById('teamAName').addEventListener('blur', function () { resolveAndBadge('A'); });
document.getElementById('teamBName').addEventListener('blur', function () { resolveAndBadge('B'); });
getNflTeams().catch(function () {});
resolveAndBadge('A'); resolveAndBadge('B');
recalc();
renderLog();
renderMatchupData();
