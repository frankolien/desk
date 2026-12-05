import { createPublicClient, http } from "viem";
import { mainnet } from "viem/chains";

import { cleanTag, deskProfiles, tagOwner } from "./_profile.mjs";
import { kolNames } from "./_kols.mjs";
import { linkedEvm, linkedSolana } from "./_link.mjs";

export const MAX_ADDRESSES = 50;
export class NameLookupUnavailable extends Error {}
const MONAD_CHAIN_ID = "143";
const NNS_URL = "https://api.nad.domains/v1/protocol/profiles";
const NADFUN_URL = "https://api.nad.fun/profile/";
const NEYNAR_URL = "https://api.neynar.com/v2/farcaster/user/bulk-by-address/";
const SNS_PRIMARY_URL = "https://sns-api.bonfida.com/v2/user/fav-domains/";
const SNS_RESOLVERS = ["https://sdk-proxy.sns.id", "https://sdk-proxy-v2.sns.id"];
const TTL_SECONDS = 24 * 3600;
const NADFUN_DEFAULT_IMAGE = /\/default_profile_\d+\.png$/i;

const text = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);
const evmAddress = (value) => /^0x[a-fA-F0-9]{40}$/.test(value);
const solanaAddress = (value) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);
const identityKey = (address) => evmAddress(address) ? address.toLowerCase() : address;

async function snsPrimary(addresses, fetchImpl) {
  const found = new Map();
  for (let start = 0; start < addresses.length; start += 20) {
    const batch = addresses.slice(start, start + 20);
    try {
      const response = await fetchImpl(`${SNS_PRIMARY_URL}${batch.join(",")}`);
      if (!response.ok) continue;
      const body = await response.json();
      for (const address of batch) {
        const domain = text(body?.[address]);
        if (domain) found.set(address, { name: domain.endsWith(".sol") ? domain : `${domain}.sol` });
      }
    } catch {}
  }
  return found;
}

export function ensReader(rpcURL = process.env.ETHEREUM_RPC || "https://ethereum-rpc.publicnode.com") {
  const client = createPublicClient({ chain: mainnet, transport: http(rpcURL, { timeout: 8_000, batch: true }) });
  return async function ens(address) {
    const name = await client.getEnsName({ address });
    if (!name) return null;
    const [avatar, x] = await Promise.all([
      client.getEnsAvatar({ name }).catch(() => null),
      client.getEnsText({ name, key: "com.twitter" }).catch(() => null),
    ]);
    return { name, avatar: text(avatar), x: text(x)?.replace(/^@/, "") ?? null };
  };
}

async function nadNames(addresses, fetchImpl) {
  const found = new Map();
  if (addresses.length === 0) return found;
  try {
    const response = await fetchImpl(`${NNS_URL}?addrs=${addresses.join(";")}&chainId=${MONAD_CHAIN_ID}`);
    if (!response.ok) return found;
    const body = await response.json();
    for (const row of body?.profiles ?? []) {
      const name = text(row?.primaryName);
      if (name && row?.addr) found.set(row.addr.toLowerCase(), { name, avatar: text(row.avatar) });
    }
  } catch {}
  return found;
}

/// nad.fun answers for every address; one that never set a profile echoes its address as
/// the nickname with a numbered default picture, and that is not a profile.
async function nadFun(address, fetchImpl) {
  try {
    const response = await fetchImpl(`${NADFUN_URL}${address}`);
    if (!response.ok) return null;
    const info = (await response.json())?.account_info;
    const nickname = text(info?.nickname);
    const name = nickname && nickname.toLowerCase() !== address.toLowerCase() ? nickname : null;
    const image = text(info?.image_uri);
    const avatar = image && !NADFUN_DEFAULT_IMAGE.test(image) ? image : null;
    if (!name && !avatar) return null;
    return { name, avatar, bio: text(info?.bio) };
  } catch {
    return null;
  }
}

/// An address can belong to several Farcaster accounts; a name starting with "!" is an
/// unregistered placeholder. The account that verified this address wins, then the most followed.
export function pickFarcasterUser(address, users) {
  const lower = address.toLowerCase();
  const solana = solanaAddress(address);
  const verified = (user) => (user?.verified_addresses?.eth_addresses ?? [])
    .some((entry) => String(entry).toLowerCase() === lower);
  return (Array.isArray(users) ? users : [])
    .filter((user) => text(user?.username) && !user.username.startsWith("!"))
    .filter((user) => !solana || (user?.verified_addresses?.sol_addresses ?? []).includes(address))
    .sort((a, b) => (Number(verified(b)) - Number(verified(a))) || ((b.follower_count ?? 0) - (a.follower_count ?? 0)))[0] ?? null;
}

async function farcaster(addresses, fetchImpl, key) {
  const found = new Map();
  if (!key || addresses.length === 0) return found;
  try {
    const response = await fetchImpl(`${NEYNAR_URL}?addresses=${addresses.join(",")}`, { headers: { "x-api-key": key } });
    if (!response.ok) return found;
    const body = await response.json();
    for (const [address, users] of Object.entries(body ?? {})) {
      const user = pickFarcasterUser(address, users);
      const username = text(user?.username);
      if (!username) continue;
      found.set(identityKey(address), {
        name: text(user.display_name) ?? username,
        username,
        avatar: text(user.pfp_url),
        bio: text(user.profile?.bio?.text),
      });
    }
  } catch {}
  return found;
}

export function describeIdentity(address, { desk = null, kol = null, nad = null, fun = null, ens = null, sns = null, cast = null, perpl = null } = {}) {
  const sources = [
    desk && { source: "desk", name: desk.name ?? null, avatar: desk.avatar ?? null, bio: desk.bio ?? null },
    kol && { source: "kol", name: kol.name, avatar: kol.avatar ?? null, x: kol.x ?? null },
    nad && { source: "nad", name: nad.name, avatar: nad.avatar ?? null },
    fun && { source: "nadfun", name: fun.name, avatar: fun.avatar ?? null, bio: fun.bio ?? null },
    ens && { source: "ens", name: ens.name, avatar: ens.avatar ?? null, x: ens.x ?? null },
    sns && { source: "sns", name: sns.name, avatar: sns.avatar ?? null },
    cast && { source: "farcaster", name: cast.name, avatar: cast.avatar ?? null, bio: cast.bio ?? null },
  ].filter(Boolean);
  const named = sources.find((entry) => entry.name);
  const first = (field) => sources.find((entry) => entry[field])?.[field] ?? null;
  return {
    address,
    name: named?.name ?? (desk?.tag ? `@${desk.tag}` : null),
    source: named?.source ?? (desk?.tag ? "desk" : null),
    tag: desk?.tag ?? null,
    avatar: named?.avatar ?? first("avatar"),
    // A Desk bio is the person's own words, so it leads whichever name is shown.
    bio: desk?.bio ?? named?.bio ?? first("bio"),
    x: named?.x ?? first("x"),
    farcaster: cast?.username ?? null,
    perplAccount: perpl ?? null,
  };
}

// Versioned: known traders were added on 25 Nov 2026, and day-old answers without them must not stand.
const cacheKey = (address) => `id2:${address}`;

export async function resolveIdentities(addresses, { fetchImpl = fetch, chain = null, store = null, ens = null, neynarKey = process.env.NEYNAR_API_KEY, fresh = false } = {}) {
  const wanted = [...new Set(addresses.map(identityKey).filter((value) => evmAddress(value) || solanaAddress(value)))];
  const identities = {};
  let missing = wanted;

  if (store && !fresh) {
    const cached = await store.mget(wanted.map(cacheKey)).catch(() => wanted.map(() => null));
    missing = [];
    wanted.forEach((address, index) => {
      try {
        if (cached[index]) identities[address] = JSON.parse(cached[index]);
        else missing.push(address);
      } catch {
        missing.push(address);
      }
    });
  }
  if (missing.length === 0) return identities;

  const evm = missing.filter(evmAddress);
  const solana = missing.filter(solanaAddress);
  // A Solana address a passkey proved is its own carries that account's Desk profile.
  const [solanaLinks, evmLinks] = await Promise.all([linkedEvm(store, solana), linkedSolana(store, evm)]);
  const [desks, nad, sns, casts, funs, enses, perpls, kols] = await Promise.all([
    deskProfiles(store, [...new Set([...missing, ...solanaLinks.values()])]),
    nadNames(evm, fetchImpl),
    snsPrimary(solana, fetchImpl),
    farcaster(missing, fetchImpl, neynarKey),
    Promise.all(missing.map((address) => (evmAddress(address) ? nadFun(address, fetchImpl) : null))),
    Promise.all(missing.map((address) => (evmAddress(address) && ens ? ens(address).catch(() => null) : null))),
    Promise.all(missing.map((address) => (evmAddress(address) && chain
      ? chain.accountByAddress(address).then((account) =>
        (account && account.accountId !== 0n ? account.accountId.toString() : null)).catch(() => null)
      : null))),
    kolNames(store, solana, { fetchImpl }).catch(() => new Map()),
  ]);

  missing.forEach((address, index) => {
    const linked = solanaLinks.get(address);
    const identity = describeIdentity(address, {
      desk: desks.get(address) ?? (linked ? desks.get(linked) : undefined), kol: kols.get(address), nad: nad.get(address), fun: funs[index], ens: enses[index], sns: sns.get(address), cast: casts.get(address), perpl: perpls[index],
    });
    if (linked) identity.evm = linked;
    if (evmLinks.has(address)) identity.solana = evmLinks.get(address);
    identities[address] = identity;
    if (store) store.set(cacheKey(address), JSON.stringify(identity), { ex: TTL_SECONDS }).catch(() => {});
  });
  return identities;
}

/// Keeps the chain with the result: a Solana public key must never be treated as a Perpl/EVM address.
export async function lookupName(query, { fetchImpl = fetch, ensAddress = null, neynarKey = process.env.NEYNAR_API_KEY, store = null } = {}) {
  const text = String(query ?? "").trim();
  if (/^0x[a-fA-F0-9]{40}$/.test(text)) return { address: text.toLowerCase(), source: "address" };
  const lower = text.toLowerCase();
  // A Desk tag answers before any other name service: "@frank", "frank" or "frank.desk".
  if (store) {
    const { tag } = cleanTag(lower);
    const owner = tag ? await tagOwner(store, tag) : null;
    if (owner) {
      const solana = (await linkedSolana(store, [owner])).get(owner);
      return { address: owner, source: "desk", name: `@${tag}`, ...(solana ? { solana } : {}) };
    }
    if (lower.endsWith(".desk")) return null;
  }
  if (/\.(sol|sns|solana)$/.test(lower)) {
    const name = lower.endsWith(".solana") ? `${lower.slice(0, -7)}.sol` : lower;
    if (!/^(?:[a-z0-9-]+\.){1,2}(?:sol|sns)$/.test(name)) return null;
    // Bonfida's v2 proxy began answering "Unsupported TLD" for every name in Nov 2026; v1
    // still resolves, so it goes first and v2 stays as the fallback.
    let reached = false;
    for (const host of SNS_RESOLVERS) {
      try {
        const response = await fetchImpl(`${host}/resolve/${encodeURIComponent(name)}`);
        if (response.status >= 500) continue;
        reached = true;
        const body = response.ok ? await response.json() : null;
        const address = String(body?.s === "ok" ? body.result : "");
        if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) return { address, source: "sns", chain: "solana", name };
      } catch { /* the next resolver */ }
    }
    if (!reached) throw new NameLookupUnavailable("Solana name service is unavailable.");
    return null;
  }
  if (lower.endsWith(".nad")) {
    try {
      const response = await fetchImpl(`https://api.nad.domains/v1/protocol/resolved-address/${encodeURIComponent(lower)}?chainId=143`);
      const body = response.ok ? await response.json() : null;
      const address = String(body?.resolvedAddress ?? "");
      if (/^0x[a-fA-F0-9]{40}$/.test(address)) return { address: address.toLowerCase(), source: "nad" };
    } catch {}
    return null;
  }
  if (lower.endsWith(".eth") && ensAddress) {
    try {
      const address = await ensAddress(lower);
      if (address) return { address: address.toLowerCase(), source: "ens" };
    } catch { throw new NameLookupUnavailable("ENS lookup is unavailable."); }
    return null;
  }
  const handle = lower.replace(/^@/, "");
  if (neynarKey && /^[a-z0-9_.-]{1,32}$/.test(handle)) {
    try {
      const response = await fetchImpl(`https://api.neynar.com/v2/farcaster/user/by_username?username=${encodeURIComponent(handle)}`, { headers: { "x-api-key": neynarKey } });
      const user = response.ok ? (await response.json())?.user : null;
      const address = (user?.verified_addresses?.eth_addresses ?? [])[0] ?? user?.custody_address;
      if (/^0x[a-fA-F0-9]{40}$/.test(String(address ?? ""))) return { address: String(address).toLowerCase(), source: "farcaster" };
    } catch {}
  }
  return null;
}

const ENDINGS = [".eth", ".sol", ".nad"];

/// Every wallet a Farcaster user has verified: one handle can stand for several.
async function farcasterWallets(handle, fetchImpl, neynarKey) {
  if (!neynarKey || !/^[a-z0-9_.-]{1,32}$/.test(handle)) return [];
  try {
    const response = await fetchImpl(`https://api.neynar.com/v2/farcaster/user/by_username?username=${encodeURIComponent(handle)}`, { headers: { "x-api-key": neynarKey } });
    const user = response.ok ? (await response.json())?.user : null;
    if (!user) return [];
    const name = String(user.display_name ?? "").trim() || `@${user.username ?? handle}`;
    const evm = (user.verified_addresses?.eth_addresses ?? []).filter((a) => /^0x[a-fA-F0-9]{40}$/.test(String(a))).map((a) => ({ address: String(a).toLowerCase(), source: "farcaster", chain: "evm", name }));
    const solana = (user.verified_addresses?.sol_addresses ?? []).filter((a) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(a))).map((a) => ({ address: String(a), source: "farcaster", chain: "solana", name }));
    // The custody address signs for the account and rarely holds anything: only when there is nothing else.
    if (!evm.length && !solana.length && /^0x[a-fA-F0-9]{40}$/.test(String(user.custody_address ?? ""))) return [{ address: String(user.custody_address).toLowerCase(), source: "farcaster", chain: "evm", name }];
    return [...evm, ...solana];
  } catch { return []; }
}

/// Every wallet a typed name might mean. A name with its ending ("vitalik.eth") or an address
/// is one wallet. A name without one ("baycboshi", "endowment.ensdao") is tried as a Desk tag,
/// with each ending, and as a Farcaster handle, and every answer is kept: two services can
/// hold the same name for different people, and the person searching is the one to choose.
export async function lookupCandidates(query, { fetchImpl = fetch, ensAddress = null, neynarKey = process.env.NEYNAR_API_KEY, store = null } = {}) {
  const text = String(query ?? "").trim(), lower = text.toLowerCase();
  const deps = { fetchImpl, ensAddress, store, neynarKey: null };
  const candidate = (found, name) => found && { address: found.address, source: found.source, chain: found.chain ?? "evm", name: found.name ?? name ?? null, ...(found.solana ? { solana: found.solana } : {}) };
  if (/^0x[a-fA-F0-9]{40}$/.test(text) || /\.(eth|sol|sns|solana|nad|desk)$/.test(lower)) {
    const found = await lookupName(text, deps);
    return found ? [candidate(found, found.source === "address" ? null : lower)] : [];
  }
  const bare = lower.replace(/^@/, "");
  const quiet = (work) => work.catch(() => null);
  const [tag, endings, casts] = await Promise.all([
    quiet(lookupName(text, deps)).then((found) => (found?.source === "desk" ? candidate(found) : null)),
    Promise.all(ENDINGS.map((ending) => (/^[a-z0-9-]+(\.[a-z0-9-]+)?$/.test(bare) ? quiet(lookupName(bare + ending, deps)).then((found) => candidate(found, bare + ending)) : null))),
    farcasterWallets(bare, fetchImpl, neynarKey),
  ]);
  const seen = new Set();
  return [tag, ...endings, ...casts].filter(Boolean).filter((c) => (seen.has(c.address) ? false : seen.add(c.address)));
}

export function ensAddressReader(rpcURL = process.env.ETHEREUM_RPC || "https://ethereum-rpc.publicnode.com") {
  const client = createPublicClient({ chain: mainnet, transport: http(rpcURL, { timeout: 8_000 }) });
  return (name) => client.getEnsAddress({ name });
}
