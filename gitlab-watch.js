#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

const C = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
  red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m',
  blue: '\x1b[34m', magenta: '\x1b[35m', cyan: '\x1b[36m', white: '\x1b[37m',
};
const color = (s, ...codes) => codes.map((c) => C[c]).join('') + s + C.reset;

function loadDotenv() {
  const p = path.join(__dirname, '.env');
  if (!fs.existsSync(p)) return;
  for (const raw of fs.readFileSync(p, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const idx = line.indexOf('=');
    const key = line.slice(0, idx).trim();
    let val = line.slice(idx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}

loadDotenv();

const BASE = (process.env.GITLAB_URL || '').replace(/\/+$/, '');
const TOKEN = process.env.GITLAB_TOKEN || '';
const GROUP = (process.env.GITLAB_GROUP || '').trim();
const USERS = (process.env.GITLAB_USERS || '').split(',').map((u) => u.trim()).filter(Boolean);
const POLL_INTERVAL = parseInt(process.env.POLL_INTERVAL || '30', 10);
const DISCORD_WEBHOOK_URL = (process.env.DISCORD_WEBHOOK_URL || '').trim();
const MR_DIGEST_TIME = (process.env.MR_DIGEST_TIME || '09:30').trim();
const MR_STALE_HOURS = parseInt(process.env.MR_STALE_HOURS || '24', 10);
const MR_REVIEWER = (process.env.MR_REVIEWER || '').trim();
const MR_EXCLUDE_PROJECTS = (process.env.MR_EXCLUDE_PROJECTS || '').split(',')
  .map((p) => p.trim().toLowerCase()).filter(Boolean);
const DIGEST_ENABLED = MR_DIGEST_TIME.toLowerCase() !== 'off';

function fail(msg) {
  process.stderr.write(color(`Error: `, 'bold', 'red') + msg + '\n');
  process.exit(1);
}

if (!BASE) fail('GITLAB_URL is not set. See the README / .env.example.');
if (!TOKEN) fail('GITLAB_TOKEN is not set. Create a personal access token with `read_api` scope.');
if (!GROUP && USERS.length === 0) {
  fail('Set GITLAB_GROUP and/or GITLAB_USERS so the tool knows whom to watch.');
}
if (!DISCORD_WEBHOOK_URL) {
  fail('DISCORD_WEBHOOK_URL is not set. This tool posts team activity to Discord — set the webhook URL. See README.');
}
if (DIGEST_ENABLED && !/^([01]?\d|2[0-3]):[0-5]\d$/.test(MR_DIGEST_TIME)) {
  fail(`MR_DIGEST_TIME must be HH:MM (24h clock) or 'off', got '${MR_DIGEST_TIME}'.`);
}
if (!Number.isInteger(MR_STALE_HOURS) || MR_STALE_HOURS < 1) {
  fail(`MR_STALE_HOURS must be a positive number of hours, got '${process.env.MR_STALE_HOURS}'.`);
}

class HttpError extends Error {
  constructor(status, body) {
    super(`HTTP ${status}`);
    this.status = status;
    this.body = body;
  }
}

async function apiGet(p, params) {
  let url = `${BASE}/api/v4${p}`;
  if (params) url += '?' + new URLSearchParams(params).toString();
  let resp;
  try {
    resp = await fetch(url, {
      headers: { 'PRIVATE-TOKEN': TOKEN, 'User-Agent': 'gitlab-team-watch' },
      signal: AbortSignal.timeout(25000),
    });
  } catch (e) {
    throw new Error(`Cannot reach ${BASE} — are you on the office network/VPN? (${e.message})`);
  }
  if (!resp.ok) {
    if (resp.status === 401) fail('401 Unauthorized — check GITLAB_TOKEN (needs `read_api` scope).');
    const body = (await resp.text()).slice(0, 200);
    throw new HttpError(resp.status, body);
  }
  return resp.json();
}

async function resolveMembers() {
  const members = new Map();

  if (GROUP) {
    const gid = /^\d+$/.test(GROUP) ? GROUP : encodeURIComponent(GROUP);
    let page = 1;
    for (;;) {
      let batch;
      try {
        batch = await apiGet(`/groups/${gid}/members/all`, { per_page: '100', page: String(page) });
      } catch (e) {
        if (e instanceof HttpError) fail(`Group '${GROUP}' not found or not accessible with this token.`);
        throw e;
      }
      if (!batch.length) break;
      for (const m of batch) members.set(m.id, { id: m.id, name: m.name, username: m.username });
      if (batch.length < 100) break;
      page += 1;
    }
  }

  for (const username of USERS) {
    const found = await apiGet('/users', { username });
    if (found.length) {
      const u = found[0];
      members.set(u.id, { id: u.id, name: u.name, username: u.username });
    } else {
      process.stderr.write(color('Warning: ', 'yellow') + `user '${username}' not found, skipping.\n`);
    }
  }

  if (members.size === 0) fail('No members resolved. Check GITLAB_GROUP / GITLAB_USERS.');
  return [...members.values()];
}

async function fetchUserEvents(user, perPage = 30) {
  let events;
  try {
    events = await apiGet(`/users/${user.id}/events`, { per_page: String(perPage), sort: 'desc' });
  } catch (e) {
    if (e instanceof HttpError) return [];
    throw e;
  }
  for (const e of events) e._user = user;
  return events;
}

const TARGET_LABEL = {
  MergeRequest: 'MR', Issue: 'issue', Note: 'comment', DiffNote: 'comment',
  Milestone: 'milestone', 'WikiPage::Meta': 'wiki',
};

function describe(event, projUrl) {
  const action = event.action_name || 'did';
  const targetType = event.target_type || '';
  const title = event.target_title || '';
  const iid = event.target_iid;

  // Masked link with <> so Discord doesn't unfurl an embed for every event.
  const link = (text, urlPath) => (projUrl ? `[${text}](<${projUrl}${urlPath}>)` : text);

  const push = event.push_data;
  if (push) {
    const count = push.commit_count || 0;
    const ref = push.ref || '';
    const plural = count === 1 ? 'commit' : 'commits';
    const ct = push.commit_title || '';
    const refText = ref ? link(ref, `/-/commits/${encodeURIComponent(ref)}`) : ref;
    const base = `pushed ${count} ${plural} to ${refText}`;
    return ct ? `${base} — ${ct}` : base;
  }

  const note = event.note;
  if ((targetType === 'Note' || targetType === 'DiffNote') && note) {
    const anchor = `#note_${note.id}`;
    if (note.noteable_type === 'MergeRequest' && note.noteable_iid != null) {
      return `${action} MR ${link(`!${note.noteable_iid}`, `/-/merge_requests/${note.noteable_iid}${anchor}`)}`;
    }
    if (note.noteable_type === 'Issue' && note.noteable_iid != null) {
      return `${action} issue ${link(`#${note.noteable_iid}`, `/-/issues/${note.noteable_iid}${anchor}`)}`;
    }
    if (note.noteable_type === 'Commit' && note.commit_id) {
      return `${action} commit ${link(note.commit_id.slice(0, 8), `/-/commit/${note.commit_id}${anchor}`)}`;
    }
  }

  const label = TARGET_LABEL[targetType] ?? targetType.toLowerCase();
  let ref = '';
  if (targetType === 'MergeRequest' && iid != null) ref = ' ' + link(`!${iid}`, `/-/merge_requests/${iid}`);
  else if (targetType === 'Issue' && iid != null) ref = ' ' + link(`#${iid}`, `/-/issues/${iid}`);

  const parts = [action];
  if (label) parts.push(label + ref);
  let desc = parts.join(' ').trim();
  if (title && label !== 'comment') desc += `: ${title}`;
  return desc;
}

const projectCache = new Map();
async function projectInfo(event) {
  const pid = event.project_id;
  if (pid == null) return { path: '', url: '' };
  if (!projectCache.has(pid)) {
    try {
      const proj = await apiGet(`/projects/${pid}`);
      projectCache.set(pid, {
        path: proj.path_with_namespace || String(pid),
        url: proj.web_url || '',
      });
    } catch {
      projectCache.set(pid, { path: String(pid), url: '' });
    }
  }
  return projectCache.get(pid);
}

function clockTime(iso) {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '--:--:--';
  return new Date(t).toLocaleTimeString('en-GB', { hour12: false });
}

async function discordLine(event) {
  const author = (event.author && event.author.name) || event._user.name;
  const { path: proj, url: projUrl } = await projectInfo(event);
  const time = clockTime(event.created_at || '');
  const projPart = proj ? ` · \`${proj}\`` : '';
  return `\`${time}\`  **${author}**  ${describe(event, projUrl)}${projPart}`;
}

async function postToDiscord(content) {
  if (!DISCORD_WEBHOOK_URL) return;
  try {
    await fetch(DISCORD_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'gitlab-team-watch' },
      body: JSON.stringify({ content: content.slice(0, 1990), allowed_mentions: { parse: [] } }),
      signal: AbortSignal.timeout(15000),
    });
  } catch {
  }
}

async function postLines(title, lines) {
  let first = true;
  let chunk = [], size = title.length + 1;
  for (const line of lines) {
    if (size + line.length + 1 > 1900 && chunk.length) {
      await postToDiscord((first ? title + '\n' : '') + chunk.join('\n'));
      first = false; chunk = []; size = 0;
    }
    chunk.push(line);
    size += line.length + 1;
  }
  if (chunk.length) await postToDiscord((first ? title + '\n' : '') + chunk.join('\n'));
}

async function notifyDiscord(newEvents) {
  if (!DISCORD_WEBHOOK_URL || newEvents.length === 0) return;

  const ordered = [...newEvents].reverse();
  const lines = [];
  for (const e of ordered) lines.push(await discordLine(e));

  const n = ordered.length;
  await postLines(`**${n} new event${n === 1 ? '' : 's'}**`, lines);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const FETCH_CONCURRENCY = Math.max(1, parseInt(process.env.FETCH_CONCURRENCY || '8', 10));

async function mapPool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function run() {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await worker(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

function stamp() {
  return new Date().toLocaleTimeString('en-GB', { hour12: false });
}
function log(msg) {
  process.stdout.write(color(`[${stamp()}] `, 'dim') + msg + '\n');
}
function warn(msg) {
  process.stderr.write(color(`[${stamp()}] `, 'dim') + color('warn ', 'yellow') + msg + '\n');
}

// ---- Daily review digest: MRs that are open, non-draft, unapproved, and
// ---- quiet for MR_STALE_HOURS+. Posted once a day at MR_DIGEST_TIME.

async function fetchPaged(p, params) {
  const out = [];
  for (let page = 1; ; page++) {
    const batch = await apiGet(p, { ...params, per_page: '100', page: String(page) });
    out.push(...batch);
    if (batch.length < 100) break;
  }
  return out;
}

function waitingFor(iso) {
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return '?';
  const hours = Math.floor(ms / 3600000);
  const days = Math.floor(hours / 24);
  if (days >= 1) return days + 'd' + (hours % 24 ? ` ${hours % 24}h` : '');
  return `${hours}h`;
}

function mrProjectPath(mr) {
  const full = mr.references && mr.references.full;
  if (full) return full.replace(/!\d+$/, '');
  const m = /^https?:\/\/[^/]+\/(.+?)\/-\//.exec(mr.web_url || '');
  return m ? m[1] : '';
}

// Matches entries in MR_EXCLUDE_PROJECTS against the project's name
// (`wms-i18n`) or its full path (`wms/backend/wms-i18n`), case-insensitively.
function isExcludedProject(mr) {
  if (!MR_EXCLUDE_PROJECTS.length) return false;
  const path = mrProjectPath(mr).toLowerCase();
  const name = path.slice(path.lastIndexOf('/') + 1);
  return MR_EXCLUDE_PROJECTS.includes(path) || MR_EXCLUDE_PROJECTS.includes(name);
}

function digestLine(mr) {
  const ref = mr.web_url ? `[!${mr.iid}](<${mr.web_url}>)` : `!${mr.iid}`;
  const author = (mr.author && mr.author.name) || 'unknown';
  const proj = mrProjectPath(mr);
  const projPart = proj ? ` · \`${proj}\`` : '';
  return `${ref}: ${mr.title} — ${author} · waiting ${waitingFor(mr.updated_at)}${projPart}`;
}

async function collectWaitingMRs(members, reviewer) {
  const byId = new Map();

  if (reviewer) {
    // Only MRs where `reviewer` is an assigned reviewer, across every project
    // the token can see.
    const mrs = await fetchPaged('/merge_requests',
      { scope: 'all', state: 'opened', wip: 'no', reviewer_username: reviewer });
    for (const mr of mrs) byId.set(mr.id, mr);
  } else {
    if (GROUP) {
      const gid = /^\d+$/.test(GROUP) ? GROUP : encodeURIComponent(GROUP);
      const mrs = await fetchPaged(`/groups/${gid}/merge_requests`, { state: 'opened', wip: 'no' });
      for (const mr of mrs) byId.set(mr.id, mr);
    }

    if (USERS.length) {
      const userSet = new Set(USERS.map((u) => u.toLowerCase()));
      const watched = members.filter((m) => userSet.has((m.username || '').toLowerCase()));
      const perUser = await mapPool(watched, FETCH_CONCURRENCY, (m) =>
        fetchPaged('/merge_requests', { scope: 'all', state: 'opened', wip: 'no', author_id: String(m.id) })
          .catch(() => []));
      for (const mr of perUser.flat()) byId.set(mr.id, mr);
    }
  }

  const cutoff = Date.now() - MR_STALE_HOURS * 3600000;
  const quiet = [...byId.values()].filter((mr) =>
    !mr.draft && !mr.work_in_progress &&
    !isExcludedProject(mr) &&
    Date.parse(mr.updated_at || '') < cutoff);

  const unapproved = await mapPool(quiet, FETCH_CONCURRENCY, async (mr) => {
    try {
      const a = await apiGet(`/projects/${mr.project_id}/merge_requests/${mr.iid}/approvals`);
      return !(a.approved_by && a.approved_by.length);
    } catch {
      return true; // can't tell — better to over-report than hide a stuck MR
    }
  });

  const waiting = quiet.filter((_, i) => unapproved[i]);
  waiting.sort((a, b) => String(a.updated_at || '').localeCompare(String(b.updated_at || '')));
  return waiting;
}

async function runDigest(members, reviewer) {
  const waiting = await collectWaitingMRs(members, reviewer);
  if (!waiting.length) {
    log(color('Review digest: nothing waiting for review — not posting.', 'dim'));
    return;
  }
  const n = waiting.length;
  const title = `**${n} MR${n === 1 ? '' : 's'} waiting for ${reviewer ? 'your ' : ''}review**` +
    ` (quiet ${MR_STALE_HOURS}h+, no approvals)`;
  await postLines(title, waiting.map(digestLine));
  log(`Review digest posted: ${n} MR(s) waiting.`);
}

// Ticks every 30s instead of one long sleep so it fires promptly after
// sleep/wake, and starting the daemon after digest time still posts today's.
// Only a successful post marks the day done, so outages retry until it lands.
async function digestScheduler(members, reviewer) {
  const [hh, mm] = MR_DIGEST_TIME.split(':').map(Number);
  let lastFired = '';
  for (;;) {
    const now = new Date();
    const due = now.getHours() > hh || (now.getHours() === hh && now.getMinutes() >= mm);
    if (due && lastFired !== now.toDateString()) {
      try {
        await runDigest(members, reviewer);
        lastFired = now.toDateString();
      } catch (err) {
        warn(`review digest: ${err.message} — retrying in 30s`);
      }
    }
    await sleep(30000);
  }
}

async function main() {
  const digestNow = process.argv.includes('--digest-now');

  // Whose review queue the digest covers: MR_REVIEWER username, the token
  // owner when unset, or the whole team when set to `any`.
  let reviewer = '';
  if (DIGEST_ENABLED || digestNow) {
    reviewer = MR_REVIEWER.toLowerCase() === 'any' ? ''
      : MR_REVIEWER || (await apiGet('/user')).username;
  }

  if (digestNow) {
    const members = reviewer ? [] : await resolveMembers();
    await runDigest(members, reviewer);
    return;
  }

  const watching = [
    GROUP ? `group ${GROUP}` : '',
    GROUP && USERS.length ? ' + ' : '',
    USERS.length ? `users ${USERS.join(',')}` : '',
  ].join('');
  log(color(`Resolving team members from ${watching} …`, 'dim'));

  const members = await resolveMembers();

  log(color(`Watching ${members.length} member(s) on ${BASE}.`, 'green') +
    ` Polling every ${POLL_INTERVAL}s, posting to Discord. Ctrl-C to quit.`);
  if (DIGEST_ENABLED) {
    const scope = reviewer ? `MRs waiting on ${reviewer}` : 'team MRs';
    log(color(`Daily review digest at ${MR_DIGEST_TIME} — ${scope}, quiet ${MR_STALE_HOURS}h+, no approvals.`, 'dim'));
    digestScheduler(members, reviewer).catch((e) => warn(`review digest loop stopped: ${e.message}`));
  }

  // Remember which events we've already handled so we don't re-notify. Bounded
  // so a long-running daemon doesn't grow this set forever; old ids fall out of
  // GitLab's recent-events window long before they're evicted, so they can't
  // resurface as "new".
  const seen = new Set();
  const seenOrder = [];
  const SEEN_CAP = Math.max(2000, members.length * 200);
  function markSeen(id) {
    if (seen.has(id)) return;
    seen.add(id);
    seenOrder.push(id);
    if (seenOrder.length > SEEN_CAP) seen.delete(seenOrder.shift());
  }

  let firstPoll = true;

  async function poll() {
    const perUser = await mapPool(members, FETCH_CONCURRENCY, (m) => fetchUserEvents(m));
    const byId = new Map();
    for (const e of perUser.flat()) {
      if (e.id != null) byId.set(e.id, e);
    }
    const fresh = [...byId.values()].filter((e) => !seen.has(e.id));
    for (const e of fresh) markSeen(e.id);
    fresh.sort((a, b) =>
      String(b.created_at || '').localeCompare(String(a.created_at || '')));
    return fresh;
  }

  process.on('SIGINT', () => { log(color('Stopped.', 'dim')); process.exit(0); });

  for (;;) {
    try {
      const fresh = await poll();
      if (firstPoll) {
        log(color(`Primed feed with ${fresh.length} recent event(s) — no notifications sent.`, 'cyan'));
      } else if (fresh.length) {
        await notifyDiscord(fresh);
        log(`${fresh.length} new event(s) posted to Discord.`);
      } else {
        log(color('No new events.', 'dim'));
      }
      firstPoll = false;
    } catch (err) {
      warn(`${err.message} — retrying in ${POLL_INTERVAL}s`);
    }
    await sleep(POLL_INTERVAL * 1000);
  }
}

main().catch((e) => fail(e.message));
