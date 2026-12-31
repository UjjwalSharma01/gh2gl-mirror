// Mirrors this job's slice of the repo list into private Tangled repos. It never pushes to a public one.
// The repo declaration lives in Tangled's private pocket service, the git data and manifest on a knot, and pushes go over SSH only.
import { resolveTxt } from "node:dns/promises";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  errorText, git, glSlug, pool, redact, registerSecrets, remoteRefs, sameRefs, selectBatch, withRetry,
} from "../lib.js";

const {
  REPOS_JSON,
  BATCH_INDEX,
  BATCH_COUNT,
  GH_USER,
  GH_TOKEN,
  TANGLED_HANDLE,
  TANGLED_APP_PASSWORD,
  TANGLED_SSH_KEY,
  TANGLED_KNOT,
  TANGLED_IMPORT_TOKEN,
  RESULTS_DIR,
  FORCE_FULL,
  CONCURRENCY,
} = process.env;

for (const key of ["REPOS_JSON", "BATCH_INDEX", "BATCH_COUNT", "GH_USER", "GH_TOKEN", "TANGLED_HANDLE", "TANGLED_APP_PASSWORD", "TANGLED_SSH_KEY", "TANGLED_IMPORT_TOKEN"]) {
  if (!process.env[key]) {
    console.error(`Missing env: ${key}`);
    process.exit(1);
  }
}

registerSecrets(GH_TOKEN, TANGLED_APP_PASSWORD, TANGLED_IMPORT_TOKEN);

const DECLARATION_NSID = "org.tangled.repo.declaration";
const POCKET_URL = "https://api.tangled.org";
const POCKET_DID = "did:web:tangled.org"; // the audience the website reads under
const DEFAULT_KNOT = "knot1.tangled.sh";
const KNOT = TANGLED_KNOT || DEFAULT_KNOT;
const KNOT_URL = `https://${KNOT}`;
const KNOT_DID = `did:web:${KNOT}`;
const SSH_HOST = KNOT === DEFAULT_KNOT ? "tangled.org" : KNOT;

// A GitHub mirror clone also carries refs/pull/*, which Tangled would keep.
const REFSPECS = ["+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*", "+refs/notes/*:refs/notes/*"];

// Tangled lowercases the record key and rejects "..".
const tangledSlug = (name) => glSlug(name).replace(/\.{2,}/g, ".").toLowerCase();

const DESCRIPTION_LIMIT = 140; // graphemes, per the org.tangled.repo.manifest lexicon
const segmenter = new Intl.Segmenter();

function clip(text, max) {
  const graphemes = Array.from(segmenter.segment(text), (s) => s.segment);
  return graphemes.length <= max ? text : `${graphemes.slice(0, max - 1).join("").trimEnd()}…`;
}

// Undefined fields are dropped by JSON.stringify, which clears them on the record.
function recordMeta(repo) {
  const description = repo.description?.trim();
  const homepage = repo.homepage?.trim();
  return {
    description: description ? clip(description, DESCRIPTION_LIMIT) : undefined,
    website: homepage ? (/^https?:\/\//i.test(homepage) ? homepage : `https://${homepage}`) : undefined,
  };
}

// Memoizes an async lookup, but forgets a failure so the next caller retries it.
function lazy(fn) {
  let promise;
  return () => (promise ??= fn().catch((err) => {
    promise = undefined;
    throw err;
  }));
}

async function xrpc(base, nsid, { token, query = {}, body } = {}) {
  const url = new URL(`/xrpc/${nsid}`, base);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  const res = await fetch(url, {
    method: body ? "POST" : "GET",
    headers: {
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(body && { "Content-Type": "application/json" }),
    },
    body: body && JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`${nsid} ${res.status}: ${redact(data.message || data.error || res.statusText)}`);
    err.code = data.error;
    throw err;
  }
  return data;
}

async function resolveDid(handle) {
  if (handle.startsWith("did:")) return handle;
  try {
    const txt = (await resolveTxt(`_atproto.${handle}`)).flat().find((t) => t.startsWith("did="));
    if (txt) return txt.slice(4);
  } catch {}
  const res = await fetch(`https://${handle}/.well-known/atproto-did`);
  const did = (await res.text()).trim();
  if (res.ok && did.startsWith("did:")) return did;
  throw new Error(`Tangled handle '${handle}' did not resolve to a DID`);
}

async function resolvePds(did) {
  const docUrl = did.startsWith("did:web:")
    ? `https://${did.slice(8)}/.well-known/did.json`
    : `https://plc.directory/${did}`;
  const res = await fetch(docUrl);
  if (!res.ok) throw new Error(`DID document for ${did}: ${res.status} ${res.statusText}`);
  const pds = (await res.json()).service?.find((s) => s.id.endsWith("#atproto_pds"))?.serviceEndpoint;
  if (!pds) throw new Error(`DID document for ${did} lists no PDS`);
  return pds;
}

function configureSsh(privateKey) {
  const dir = mkdtempSync(join(tmpdir(), "tangled-ssh-"));
  const keyFile = join(dir, "id");
  writeFileSync(keyFile, privateKey.endsWith("\n") ? privateKey : `${privateKey}\n`, { mode: 0o600 });
  process.env.GIT_SSH_COMMAND = [
    "ssh", "-i", keyFile, "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=accept-new", "-o", `UserKnownHostsFile=${join(dir, "known_hosts")}`,
  ].join(" ");
}

const identity = lazy(async () => {
  const did = await resolveDid(TANGLED_HANDLE);
  return { did, pds: await resolvePds(did) };
});

const session = lazy(async () => {
  const { did, pds } = await identity();
  const { accessJwt } = await xrpc(pds, "com.atproto.server.createSession", {
    body: { identifier: did, password: TANGLED_APP_PASSWORD },
  });
  registerSecrets(accessJwt);
  return accessJwt;
});

async function serviceToken(aud, lxm) {
  const { pds } = await identity();
  const { token } = await xrpc(pds, "com.atproto.server.getServiceAuth", {
    token: await session(),
    query: { aud, lxm, exp: Math.floor(Date.now() / 1000) + 60 },
  });
  return token;
}

// The knot lists only private repos here, so anything missing is treated as public.
async function assertPrivate(repoDid) {
  const { spaces } = await xrpc(KNOT_URL, "org.tangled.space.listSpaces", {
    token: await serviceToken(KNOT_DID, "org.tangled.space.listSpaces"),
    query: { spaces: repoDid },
  });
  if (!spaces?.some((space) => space.uri === repoDid)) {
    throw new Error("Tangled repo is not confirmed private, so nothing was pushed. Delete it and run again.");
  }
}

async function waitForImport(repoDid) {
  for (let i = 0; i < 60; i++) {
    const { status, reason } = await xrpc(KNOT_URL, "org.tangled.repo.getImportStatus", {
      token: await serviceToken(repoDid, "org.tangled.repo.getImportStatus"),
      query: { repo: repoDid },
    });
    if (status === "failed" || status === "partial") throw new Error(`import ${status}: ${reason ?? "no reason given"}`);
    if (status !== "fetching") return;
    await new Promise((resolve) => setTimeout(resolve, 10_000));
  }
  throw new Error("import still running after 10 minutes");
}

// The import brings refs but maybe not LFS objects, so matching refs can't be trusted for a new repo.
const imported = new Set();

// Private repos are declared in pocket, not on the PDS, so their names stay private.
async function pocket(method, options) {
  const nsid = `com.bad-example.pocket.${method}`;
  return xrpc(POCKET_URL, nsid, { token: await serviceToken(POCKET_DID, nsid), ...options });
}

// Returns null for an empty GitHub repo, which has nothing to import.
async function ensureRepo(repo, log) {
  const rkey = tangledSlug(repo.name);
  const { did } = await identity();
  const urlFor = (repoDid) => `ssh://git@${SSH_HOST}/${repoDid}`;

  let declaration;
  try {
    declaration = await pocket("getRecord", { query: { repo: did, collection: DECLARATION_NSID, rkey } });
  } catch (err) {
    if (err.code !== "RecordNotFound") throw err;
  }

  if (declaration) {
    await assertPrivate(declaration.value.repo);
    return urlFor(declaration.value.repo);
  }

  const source = `https://x-access-token:${TANGLED_IMPORT_TOKEN}@github.com/${GH_USER}/${repo.name}.git`;
  const refs = await remoteRefs(source);
  if (!refs) throw new Error("the import token cannot read this GitHub repo");
  if (!refs.size) return null;

  // Importing keeps the SHA-1 history; an empty Tangled repo would be SHA-256 and refuse it.
  const createdAt = new Date().toISOString();
  const { did: repoDid } = await xrpc(KNOT_URL, "org.tangled.repo.createRepo", {
    token: await serviceToken(KNOT_DID, "org.tangled.repo.createRepo"),
    body: {
      name: rkey,
      private: true,
      createdAt,
      ...recordMeta(repo),
      source: { $type: "org.tangled.repo.defs#sourceExternal", uri: source },
    },
  });
  if (!repoDid) throw new Error(`knot ${KNOT} returned no repo DID`);
  await assertPrivate(repoDid);
  imported.add(repo.name);

  await pocket("putRecord", {
    body: {
      repo: did,
      collection: DECLARATION_NSID,
      rkey,
      record: { $type: DECLARATION_NSID, repo: repoDid, createdAt },
    },
  });
  await waitForImport(repoDid);
  log("created private repo");
  return urlFor(repoDid);
}

async function mirror(repo, tgUrl, log) {
  const ghUrl = `https://x-access-token:${GH_TOKEN}@github.com/${GH_USER}/${repo.name}.git`;

  const full = FORCE_FULL === "true" || imported.has(repo.name);
  if (!full && sameRefs(await remoteRefs(ghUrl), await remoteRefs(tgUrl))) {
    log("refs already match, clone skipped");
    return "unchanged";
  }

  const work = mkdtempSync(join(tmpdir(), "mirror-"));
  try {
    const bare = join(work, "repo.git");
    await git(["clone", "--mirror", ghUrl, bare]);
    // A mirror clone carries only LFS pointers, so the objects are copied separately.
    const lfs = { timeoutMs: 45 * 60_000 };
    await git(["-C", bare, "lfs", "fetch", "--all", "origin"], lfs);
    await git(["-C", bare, "lfs", "push", "--all", tgUrl], lfs);
    const { out } = await git(["-C", bare, "push", "--prune", tgUrl, ...REFSPECS]);
    if (out) log(out);
    return out.includes("Everything up-to-date") ? "unchanged" : "updated";
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function writeResult(repo, status) {
  if (!RESULTS_DIR) return;
  try {
    mkdirSync(RESULTS_DIR, { recursive: true });
    writeFileSync(join(RESULTS_DIR, `${repo}.txt`), status);
  } catch {}
}

const ICON = { updated: "✓", unchanged: "—", failed: "⚠" };

async function handle(repo) {
  const lines = [];
  const log = (message) => lines.push(redact(message));
  let status = "failed";

  try {
    const tgUrl = await withRetry(() => ensureRepo(repo, log), {
      onRetry: (n, err) => log(`ensure attempt ${n} failed: ${errorText(err)}`),
    });
    if (tgUrl) {
      status = await withRetry(() => mirror(repo, tgUrl, log), {
        onRetry: (n, err) => log(`mirror attempt ${n} failed: ${errorText(err)}`),
      });
    } else {
      log("empty on GitHub, skipped");
      status = "unchanged";
    }
  } catch (err) {
    log(errorText(err));
  }

  writeResult(repo.name, status);
  console.log(`::group::${ICON[status]} ${repo.name} (${status})`);
  for (const line of lines) console.log(line);
  console.log("::endgroup::");
  return status;
}

(async () => {
  configureSsh(TANGLED_SSH_KEY);
  const repos = selectBatch(JSON.parse(REPOS_JSON), Number(BATCH_INDEX), Number(BATCH_COUNT));
  const limit = Number(CONCURRENCY) || 3;
  console.log(`Batch ${BATCH_INDEX} of ${BATCH_COUNT}: ${repos.length} repos, concurrency ${limit}`);

  const tally = { updated: 0, unchanged: 0, failed: 0 };
  await pool(repos, limit, async (repo) => {
    tally[await handle(repo)]++;
  });

  console.log(`Done — ${tally.updated} updated, ${tally.unchanged} unchanged, ${tally.failed} failed`);
  if (tally.failed) process.exitCode = 1;
})().catch((err) => {
  console.error(redact(err.message));
  process.exit(1);
});
