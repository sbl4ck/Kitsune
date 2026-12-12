import {
  getAsync, setAsync, isFresh, needsRefresh,
  episodeTTL,
} from "./smartcache.js";
import { getEpisodes as mkissaEpisodes } from "../providers/mkissa.js";
import { getEpisodes as reanimeEpisodes } from "../providers/reanime.js";
import { getEpisodes as anikotoEpisodes } from "../providers/anikoto.js";
import { getEpisodes as animeggEpisodes } from "../providers/animegg.js";
import { getEpisodes as animenosubEpisodes } from "../providers/animenosub.js";
import { getEpisodes as anizoneEpisodes } from "../providers/anizone.js";
import { getEpisodes as aniwavesEpisodes } from "../providers/aniwaves.js";
import { getEpisodes as senshiEpisodes } from "../providers/senshi.js";
import { getEpisodes as kaaEpisodes    } from "../providers/kickassanime.js";
import { getEpisodes as animedunyaEpisodes } from "../providers/animedunya.js";
import { getEpisodes as animeonsenEpisodes } from "../providers/animeonsen.js";
import { getEpisodes as anipmEpisodes } from "../providers/anipm.js";
const inflight  = new Map();
const bgRunning = new Set();

function dedupe(key, fn) {
  if (inflight.has(key)) return inflight.get(key);
  const p = Promise.resolve().then(fn).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

function bg(key, fn) {
  if (bgRunning.has(key)) return;
  bgRunning.add(key);
  Promise.resolve()
    .then(fn)
    .catch(e => console.error(`[bg:${key}]`, e.message))
    .finally(() => bgRunning.delete(key));
}

async function withCache(key, status, fetchFn) {
  const [ttl, refreshAfter] = episodeTTL(status);
  const entry = await getAsync(key);

  if (isFresh(entry)) {
    if (needsRefresh(entry)) {
      bg(key, async () => {
        const data = await fetchFn();
        await setAsync(key, data, ttl, refreshAfter);
      });
    }
    return entry.data;
  }

  // Share one upstream fetch per key, so a provider that is still loading in the
  // background (after a soft timeout) is not fetched a second time.
  return dedupe(key, async () => {
    const data = await fetchFn();
    await setAsync(key, data, ttl, refreshAfter);
    return data;
  });
}

function orderEpisodeFields(data) {
  if (!data?.episodes || typeof data.episodes !== "object") return data;
  const episodes = Object.fromEntries(Object.entries(data.episodes).map(([audio, list]) => [
    audio,
    Array.isArray(list)
      ? list.map(({ id, audio: itemAudio, sourceNumber, ...episode }) => ({
        ...(id === undefined ? {} : { id }),
        ...(sourceNumber === undefined ? {} : { sourceNumber }),
        ...(itemAudio === undefined ? {} : { audio: itemAudio }),
        ...episode,
      }))
      : list,
  ]));
  return { ...data, episodes };
}

function readTimeoutEnv() {
  try {
    const n = Number(typeof process !== "undefined" ? process.env?.PROVIDER_TIMEOUT_MS : undefined);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  } catch { return undefined; }
}

// How long a page load waits for the episode lists of all providers. Providers
// still loading after this are left out of the response but keep running in the
// background and fill their own cache, so the next load includes them.
// 0 disables the limit. If no provider has returned episodes by then, the
// response waits for the first one that does (or for all to finish).
export const PROVIDER_SOFT_TIMEOUT_MS = readTimeoutEnv() ?? 6000;

function hasEpisodes(data) {
  const eps = data?.episodes;
  if (!eps || typeof eps !== "object") return false;
  return Object.values(eps).some((list) => Array.isArray(list) && list.length > 0);
}

async function settleProviders(tasks, timeoutMs) {
  const results = {};
  const pending = tasks.map(([name, fn]) =>
    safe(name, fn).then((r) => { results[name] = r; return r; })
  );
  const all = Promise.all(pending);

  if (timeoutMs > 0) {
    let timer;
    const deadline = new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); });
    await Promise.race([all, deadline]);
    clearTimeout(timer);

    const anyEpisodes = () => Object.values(results).some((r) => r.ok && hasEpisodes(r.data));
    if (!anyEpisodes()) {
      const firstWithEpisodes = new Promise((resolve) => {
        for (const p of pending) p.then((r) => { if (r.ok && hasEpisodes(r.data)) resolve(); });
      });
      await Promise.race([all, firstWithEpisodes]);
    }
  } else {
    await all;
  }

  const out = {};
  for (const [name] of tasks) {
    const r = results[name];
    if (!r) {
      out[name] = { error: `timed out after ${timeoutMs}ms (still loading in background)`, timedOut: true };
    } else {
      out[name] = r.ok ? r.data : { error: r.error, stack: r.stack };
    }
  }
  return out;
}

export function hasTimedOutProviders(providerResult) {
  return Object.values(providerResult ?? {}).some((entry) => entry?.timedOut);
}

async function safe(label, fn) {
  try   { return { ok: true,  data: orderEpisodeFields(await fn()) }; }
  catch (e) { console.error(`[ep:${label}]`, e.message); return { ok: false, error: e.message, stack: e.stack }; }
}

const PROVIDER_ALIASES = {
  mkissa: "mkissa",
  reanime:  "reanime",
  anikoto:  "anikoto",
  animegg:  "animegg",
  animenosub: "animenosub",
  anizone: "anizone",
  aniwaves: "aniwaves",
  senshi: "senshi",
  kaa:    "kaa",
  animedunya: "animedunya",
  animeonsen: "animeonsen",
  anipm: "anipm",
};

export function resolveProviders(rawNames) {
  const resolved = new Set();
  const unknown  = [];
  for (const raw of rawNames) {
    const name = PROVIDER_ALIASES[raw.toLowerCase()];
    if (name) resolved.add(name);
    else unknown.push(raw);
  }
  return { resolved, unknown };
}

function providerFns(anilistId, status, ctx) {
  return {
    mkissa: () => withCache(`epv:match2:mkissa:${anilistId}`, status, () => mkissaEpisodes(anilistId, ctx)),
    reanime:  () => withCache(`epv:match2:reanime:${anilistId}`, status, () => reanimeEpisodes(anilistId, ctx)),
    anikoto:  () => withCache(`epv:match2:anikoto:${anilistId}`, status, () => anikotoEpisodes(anilistId, ctx)),
    animegg:  () => withCache(`epv:match2:animegg:${anilistId}`, status, () => animeggEpisodes(anilistId, ctx)),
    animenosub: () => withCache(`epv:match2:animenosub:${anilistId}`, status, () => animenosubEpisodes(anilistId, ctx)),
    anizone: () => withCache(`epv:match2:anizone:${anilistId}`, status, () => anizoneEpisodes(anilistId, ctx)),
    aniwaves: () => withCache(`epv:match2:aniwaves:${anilistId}`, status, () => aniwavesEpisodes(anilistId, ctx)),
    senshi: () => withCache(`epv:senshi:${anilistId}`,  status, () => senshiEpisodes(anilistId, ctx)),
    kaa:    () => withCache(`epv:match2:kaa:${anilistId}`, status, () => kaaEpisodes(anilistId, ctx)),
    animedunya: () => withCache(`epv:animedunya:${anilistId}`, status, () => animedunyaEpisodes(anilistId, ctx)),
    animeonsen: () => withCache(`epv:match2:animeonsen:${anilistId}`, status, () => animeonsenEpisodes(anilistId, ctx)),
    anipm: () => withCache(`epv:match2:anipm:${anilistId}`, status, () => anipmEpisodes(anilistId, ctx)),
  };
}

export async function buildFilteredEpisodesWithCache(anilistId, providers, media, anizip, { timeoutMs = PROVIDER_SOFT_TIMEOUT_MS } = {}) {
  const status = media?.status ?? "RELEASING";
  const ctx  = { media, anizip, maxPages: undefined };
  const fns  = providerFns(anilistId, status, ctx);
  return settleProviders([...providers].map((name) => [name, fns[name]]), timeoutMs);
}

export async function buildEpisodesWithCache(anilistId, media, anizip, { timeoutMs = PROVIDER_SOFT_TIMEOUT_MS } = {}) {
  const status = media?.status ?? "RELEASING";
  const ctx = { media, anizip, maxPages: undefined };
  const fns = providerFns(anilistId, status, ctx);
  return settleProviders(Object.entries(fns), timeoutMs);
}
