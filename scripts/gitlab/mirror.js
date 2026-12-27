// Ensures GitLab projects exist and mirrors this job's slice of the repo list into them.
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  errorText, git, glSlug, pool, rateLimitError, redact, registerSecrets, remoteRefs, sameRefs, selectBatch, withRetry,
} from "../lib.js";

const {
  REPOS_JSON,
  BATCH_INDEX,
  BATCH_COUNT,
  GH_USER,
  GH_TOKEN,
  GITLAB_TOKEN,
  GITLAB_HOST,
  GITLAB_NAMESPACE,
  RESULTS_DIR,
  CONCURRENCY,
} = process.env;

for (const key of ["REPOS_JSON", "BATCH_INDEX", "BATCH_COUNT", "GH_USER", "GH_TOKEN", "GITLAB_TOKEN", "GITLAB_HOST", "GITLAB_NAMESPACE"]) {
  if (!process.env[key]) {
    console.error(`Missing env: ${key}`);
    process.exit(1);
  }
}

registerSecrets(GH_TOKEN, GITLAB_TOKEN);

const GL_API = `https://${GITLAB_HOST}/api/v4`;

// Project creation is capped per day, so only short Retry-After windows are worth waiting for.
function glError(res, body) {
  const message = `GitLab ${res.status} ${res.statusText}${body ? `: ${redact(body)}` : ""}`;
  const retryAfter = Number(res.headers.get("retry-after")) || 60;
  return res.status === 429 && retryAfter <= 300 ? rateLimitError(message, retryAfter) : new Error(message);
}

async function gl(path, { method = "GET", body, raw = false } = {}) {
  const res = await fetch(GL_API + path, {
    method,
    headers: { "PRIVATE-TOKEN": GITLAB_TOKEN, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (raw) return res;
  if (!res.ok) throw glError(res, await res.text());
  return res.json();
}

async function resolveNamespaceId() {
  const q = encodeURIComponent(GITLAB_NAMESPACE);
  const wanted = GITLAB_NAMESPACE.toLowerCase();
  for (const path of [`/namespaces?search=${q}`, `/groups?search=${q}`]) {
    try {
      const found = (await gl(path)).find((n) => (n.full_path || n.path || "").toLowerCase() === wanted);
      if (found?.id) return found.id;
    } catch {}
  }
  try {
    const users = await gl(`/users?username=${q}`);
    if (users[0]?.id) return users[0].id;
  } catch {}
  throw new Error(`GitLab namespace '${GITLAB_NAMESPACE}' not found`);
}

let namespacePromise;
const namespaceId = () => (namespacePromise ??= resolveNamespaceId().catch((err) => {
  namespacePromise = undefined;
  throw err;
}));

// GitLab has no website field, so the GitHub homepage rides along in the description.
const projectDescription = (repo) => [repo.description, repo.homepage].filter(Boolean).join(" · ");

// GitLab rejects paths with consecutive special characters, such as "__".
const projectPath = (name) => glSlug(name).replace(/[-_.]{2,}/g, (run) => run[0]);

const githubUrl = (repo) => `https://x-access-token:${GH_TOKEN}@github.com/${GH_USER}/${repo}.git`;

async function ensureProject(repo, log) {
  const path = projectPath(repo.name);
  // Two repos sharing a path would force-push over each other's backup.
  const clash = JSON.parse(REPOS_JSON).find(
    (other) => other.name !== repo.name && projectPath(other.name).toLowerCase() === path.toLowerCase(),
  );
  if (clash) throw new Error(`GitLab path '${path}' is also wanted by '${clash.name}'; rename one on GitHub`);
  const enc = encodeURIComponent(`${GITLAB_NAMESPACE}/${path}`);
  const res = await gl(`/projects/${enc}`, { raw: true });
  const description = projectDescription(repo);

  if (res.ok) {
    const project = await res.json();
    const changes = {};
    if (project.visibility !== "private") changes.visibility = "private";
    if ((project.description ?? "") !== description) changes.description = description;
    if (Object.keys(changes).length) {
      await gl(`/projects/${enc}`, { method: "PUT", body: changes });
      log(`updated ${Object.keys(changes).join(", ")}`);
    }
    return path;
  }
  if (res.status !== 404) throw glError(res);

  // Project names must start with a letter, digit, emoji or underscore.
  const name = repo.name.replace(/^[-.]+/, "") || path;
  const body = { name, path, namespace_id: await namespaceId(), visibility: "private", description };
  // The object format is fixed at creation, and a SHA-1 project refuses SHA-256 pushes.
  const refs = await remoteRefs(githubUrl(repo.name));
  if ([...(refs?.values() ?? [])].some((sha) => sha.length === 64)) body.repository_object_format = "sha256";
  await gl("/projects", { method: "POST", body });
  log("created project");
  return path;
}

async function mirror(repo, glPath, log) {
  const ghUrl = githubUrl(repo);
  const glUrl = `https://oauth2:${GITLAB_TOKEN}@${GITLAB_HOST}/${GITLAB_NAMESPACE}/${glPath}.git`;

  if (sameRefs(await remoteRefs(ghUrl), await remoteRefs(glUrl))) {
    log("refs already match, clone skipped");
    return "unchanged";
  }

  const work = mkdtempSync(join(tmpdir(), "mirror-"));
  try {
    const bare = join(work, `${glPath}.git`);
    await git(["clone", "--mirror", ghUrl, bare]);
    // A mirror clone carries only LFS pointers; GitLab rejects the push unless the objects are there first.
    const lfs = { timeoutMs: 45 * 60_000 };
    await git(["-C", bare, "lfs", "fetch", "--all", "origin"], lfs);
    await git(["-C", bare, "lfs", "push", "--all", glUrl], lfs);
    const { out } = await git(["-C", bare, "push", "--mirror", glUrl]);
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

const failures = [];

const ICON = { updated: "✓", unchanged: "—", failed: "⚠" };

async function handle(repo) {
  const lines = [];
  const log = (message) => lines.push(redact(message));
  let status = "failed";

  try {
    const glPath = await withRetry(() => ensureProject(repo, log), {
      onRetry: (n, err) => log(`ensure attempt ${n} failed: ${errorText(err)}`),
    });
    status = await withRetry(() => mirror(repo.name, glPath, log), {
      onRetry: (n, err) => log(`mirror attempt ${n} failed: ${errorText(err)}`),
    });
  } catch (err) {
    log(errorText(err));
    failures.push(`${repo.name}: ${errorText(err)}`);
  }

  writeResult(repo.name, status);
  console.log(`::group::${ICON[status]} ${repo.name} (${status})`);
  for (const line of lines) console.log(line);
  console.log("::endgroup::");
  return status;
}

(async () => {
  const repos = selectBatch(JSON.parse(REPOS_JSON), Number(BATCH_INDEX), Number(BATCH_COUNT));
  const limit = Number(CONCURRENCY) || 3;
  console.log(`Batch ${BATCH_INDEX} of ${BATCH_COUNT}: ${repos.length} repos, concurrency ${limit}`);

  const tally = { updated: 0, unchanged: 0, failed: 0 };
  await pool(repos, limit, async (repo) => {
    tally[await handle(repo)]++;
  });

  console.log(`Done — ${tally.updated} updated, ${tally.unchanged} unchanged, ${tally.failed} failed`);
  if (tally.failed) {
    console.log(["", "Failed repos:", ...failures].join("\n"));
    process.exitCode = 1;
  }
})().catch((err) => {
  console.error(redact(err.message));
  process.exit(1);
});
