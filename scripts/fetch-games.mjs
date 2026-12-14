// Fetches stats for the Roblox games listed in data/games.config.json and writes data/games.json.
// Also pulls the RUSHED studio branches (Roblox groups) and the games published from the RUSHED
// dashboard (Supabase site_games), and tags every game with rushed: true/false and its branch.
// Runs in GitHub Actions (see .github/workflows/roblox-games.yml). Node 20+, no dependencies.
import { readFile, writeFile } from 'node:fs/promises';

const cfg = JSON.parse(await readFile('data/games.config.json', 'utf8'));
const get = async (url) => {
  for (let i = 0; i < 3; i++) {
    const r = await fetch(url, { headers: { accept: 'application/json' } });
    if (r.ok) return r.json();
    if (r.status === 429) { await new Promise(s => setTimeout(s, 2000 * (i + 1))); continue; }
    throw new Error(`${r.status} ${url}`);
  }
  throw new Error(`rate limited: ${url}`);
};
const chunk = (a, n) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));

const groupCfg = (cfg.groups || []).map(g => (typeof g === 'object' ? g : { id: g }));
const R = cfg.rushed || {};
const universes = new Set();
const rushedUniverses = new Map(); // universeId -> label ("RUSHED" unless the dashboard says otherwise)
for (const place of cfg.places || []) {
  try {
    const uid = (await get(`https://apis.roblox.com/universes/v1/places/${place}/universe`)).universeId;
    universes.add(uid);
    if ((R.places || []).map(String).includes(String(place))) rushedUniverses.set(String(uid), 'RUSHED');
  }
  catch (e) { console.warn('place', place, e.message); }
}
// Games published from the RUSHED dashboard (public read-only endpoint).
const sb = R.supabase || {};
if (sb.supabaseUrl && sb.supabaseAnonKey) {
  try {
    const r = await fetch(sb.supabaseUrl.replace(/\/$/, '') + (sb.endpoint || '/rest/v1/site_games?select=universe_id,place_id,name,label'), {
      headers: { accept: 'application/json', apikey: sb.supabaseAnonKey, authorization: `Bearer ${sb.supabaseAnonKey}` }
    });
    if (!r.ok) throw new Error(r.status);
    for (const row of await r.json()) {
      if (!row.universe_id) continue;
      universes.add(Number(row.universe_id));
      rushedUniverses.set(String(row.universe_id), row.label || 'RUSHED');
    }
  } catch (e) { console.warn('RUSHED site_games', e.message); }
}
// Live details for the RUSHED branch groups.
const branches = [];
for (const g of groupCfg) {
  const b = { id: g.id, name: g.name || `Group ${g.id}`, lead: g.lead || '', url: g.url || `https://www.roblox.com/communities/${g.id}`, note: g.note || '', members: null, icon: '', games: 0 };
  try {
    const info = await get(`https://groups.roblox.com/v1/groups/${g.id}`);
    if (info.name) b.name = info.name;
    if (typeof info.memberCount === 'number') b.members = info.memberCount;
    if (!b.lead && info.owner?.username) b.lead = info.owner.username;
  } catch (e) { console.warn('group', g.id, e.message); }
  try { b.icon = (await get(`https://thumbnails.roblox.com/v1/groups/icons?groupIds=${g.id}&size=150x150&format=Png&isCircular=false`)).data?.[0]?.imageUrl || ''; }
  catch (e) { console.warn('group icon', g.id, e.message); }
  branches.push(b);
}
for (const [kind, ids] of [['groups', groupCfg.map(g => g.id)], ['users', cfg.users || []]]) {
  for (const id of ids) {
    let cursor = '';
    do {
      try {
        const res = await get(`https://games.roblox.com/v2/${kind}/${id}/games?accessFilter=2&limit=50&sortOrder=Desc${cursor ? '&cursor=' + cursor : ''}`);
        res.data.forEach(g => universes.add(g.id));
        cursor = res.nextPageCursor || '';
      } catch (e) { console.warn(kind, id, e.message); cursor = ''; }
    } while (cursor);
  }
}

const ids = [...universes].filter(Boolean);
const games = [];
for (const part of chunk(ids, 50)) {
  const q = part.join(',');
  const [details, votes, icons, thumbs] = await Promise.all([
    get(`https://games.roblox.com/v1/games?universeIds=${q}`),
    get(`https://games.roblox.com/v1/games/votes?universeIds=${q}`).catch(() => ({ data: [] })),
    get(`https://thumbnails.roblox.com/v1/games/icons?universeIds=${q}&size=512x512&format=Png&isCircular=false`).catch(() => ({ data: [] })),
    get(`https://thumbnails.roblox.com/v1/games/multiget/thumbnails?universeIds=${q}&countPerUniverse=4&defaults=true&size=768x432&format=Png&isCircular=false`).catch(() => ({ data: [] }))
  ]);
  for (const d of details.data) {
    const v = votes.data.find(x => x.id === d.id) || {};
    games.push({
      universeId: d.id, placeId: d.rootPlaceId, name: d.name, description: d.description || '',
      creator: d.creator?.name || '', creatorType: d.creator?.type || '', creatorId: d.creator?.id || null, genre: d.genre || '',
      playing: d.playing || 0, visits: d.visits || 0, favorites: d.favoritedCount || 0, maxPlayers: d.maxPlayers || 0,
      upVotes: v.upVotes || 0, downVotes: v.downVotes || 0, created: d.created, updated: d.updated,
      icon: icons.data.find(x => x.targetId === d.id)?.imageUrl || '',
      thumbnails: (thumbs.data.find(x => x.universeId === d.id)?.thumbnails || []).filter(t => t.state === 'Completed').map(t => t.imageUrl)
    });
  }
}
// Optional: Roblox Open Cloud key (GitHub secret ROBLOX_API_KEY) adds platforms, age rating and social links.
const KEY = process.env.ROBLOX_API_KEY;
if (KEY) {
  for (const g of games) {
    try {
      const r = await fetch(`https://apis.roblox.com/cloud/v2/universes/${g.universeId}`, { headers: { 'x-api-key': KEY } });
      if (!r.ok) { console.warn('open cloud', g.universeId, r.status); continue; }
      const u = await r.json();
      g.platforms = ['desktop', 'mobile', 'tablet', 'console', 'vr'].filter(k => u[k + 'Enabled']);
      g.ageRating = u.ageRating || '';
      g.visibility = u.visibility || '';
      const link = k => u[k]?.uri || '';
      g.links = { discord: link('discordSocialLink'), group: link('robloxGroupSocialLink'), youtube: link('youtubeSocialLink'), twitter: link('twitterSocialLink') };
    } catch (e) { console.warn('open cloud', g.universeId, e.message); }
  }
  console.log('Open Cloud details added');
}

// Tag RUSHED games: a branch group's game gets that branch's name, other RUSHED games get their label.
for (const g of games) {
  const branch = g.creatorType === 'Group' ? branches.find(b => String(b.id) === String(g.creatorId)) : null;
  g.rushed = !!branch || rushedUniverses.has(String(g.universeId));
  g.branch = branch ? branch.name : g.rushed ? rushedUniverses.get(String(g.universeId)) || 'RUSHED' : null;
  if (branch) branch.games++;
}
const rushedGames = games.filter(g => g.rushed);
const sum = (list, k) => list.reduce((s, x) => s + (x[k] || 0), 0);
const studio = {
  name: R.name || 'RUSHED',
  url: R.url || 'https://fatalquackers.github.io/rushed/',
  founders: R.founders || ['FatalQuackers', 'SHARKDEV_ALT2'],
  branches,
  totals: {
    visits: sum(rushedGames, 'visits'), playing: sum(rushedGames, 'playing'), games: rushedGames.length,
    members: branches.reduce((s, b) => s + (b.members || 0), 0), branches: branches.length,
    allVisits: sum(games, 'visits'), allPlaying: sum(games, 'playing')
  }
};

games.sort((a, b) => b.visits - a.visits);
await writeFile('data/games.json', JSON.stringify({ updated: new Date().toISOString(), studio, games }, null, 2) + '\n');
console.log(`Wrote ${games.length} games (${rushedGames.length} RUSHED, ${branches.length} branches)`);
