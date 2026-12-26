// Add a thank-you section to a GitHub release. Safe to repeat: it replaces its own section.
// Usage: GH_TOKEN=... GITHUB_REPOSITORY=owner/repo node scripts/thank-contributors.mjs RELEASE_ID
const START = "<!-- pulse-contributors:start -->";
const END = "<!-- pulse-contributors:end -->";
const AUTOMATION = new Set([
  "claude",
  "coderabbitai",
  "codecov",
  "copilot",
  "cursoragent",
  "dependabot",
  "github-actions",
  "renovate",
  "web-flow",
]);
const COMMITS = `
  pageInfo { hasNextPage endCursor }
  nodes {
    authors(first: 20) { nodes { user { login } } }
    associatedPullRequests(first: 5) {
      nodes {
        merged
        author { __typename login }
        reviews(first: 50) { nodes { author { __typename login } } }
        closingIssuesReferences(first: 20) { nodes { author { __typename login } } }
      }
    }
  }`;

const releaseId = process.argv[2];
const { GH_TOKEN: token, GITHUB_REPOSITORY: repository = "" } = process.env;
const api = process.env.GITHUB_API_URL ?? "https://api.github.com";
const [owner, name] = repository.split("/");
if (!/^\d+$/.test(releaseId ?? "") || !token || !owner || !name) {
  throw new Error("Expected RELEASE_ID, GH_TOKEN and GITHUB_REPOSITORY");
}

async function request(method, path, body) {
  const response = await fetch(`${api}${path}`, {
    method,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "user-agent": "pulse-agent-release",
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`${method} ${path} returned ${response.status}`);
  const result = await response.json();
  if (result.errors) throw new Error(`GitHub query failed: ${JSON.stringify(result.errors)}`);
  return result;
}

/** Commits after `base`, or every commit when this is the first release. */
async function releaseCommits(base, head) {
  const commits = [];
  let cursor = null;
  do {
    const query = base
      ? `query($owner: String!, $name: String!, $base: String!, $head: String!, $cursor: String) {
          repository(owner: $owner, name: $name) {
            ref(qualifiedName: $base) {
              compare(headRef: $head) { commits(first: 50, after: $cursor) { ${COMMITS} } }
            }
          }
        }`
      : `query($owner: String!, $name: String!, $head: String!, $cursor: String) {
          repository(owner: $owner, name: $name) {
            object(expression: $head) {
              ... on Commit { history(first: 50, after: $cursor) { ${COMMITS} } }
            }
          }
        }`;
    const variables = { owner, name, head, cursor, ...(base && { base: `refs/tags/${base}` }) };
    const { data } = await request("POST", "/graphql", { query, variables });
    const page = base ? data.repository.ref?.compare?.commits : data.repository.object?.history;
    if (!page) throw new Error(`Could not read the commits of ${head}`);
    commits.push(...page.nodes);
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);
  return commits;
}

const isPerson = (actor) =>
  Boolean(actor?.login) &&
  actor.__typename !== "Bot" &&
  !/(\[bot\]|-bot)$/i.test(actor.login) &&
  !AUTOMATION.has(actor.login.toLowerCase());

function people(actors) {
  const byKey = new Map(
    actors.filter(isPerson).map(({ login }) => [login.toLowerCase(), `@${login}`]),
  );
  return [...byKey.keys()].sort().map((key) => byKey.get(key));
}
const list = new Intl.ListFormat("en", { type: "conjunction" });

const release = await request("GET", `/repos/${repository}/releases/${releaseId}`);
const notes = release.body ?? "";
// release-please links each release to a comparison with the one before. The first has no link.
const base = /\/compare\/([^\s)]+?)\.\.\./.exec(notes)?.[1];
const commits = await releaseCommits(base, release.tag_name);
const pulls = commits
  .flatMap((commit) => commit.associatedPullRequests.nodes)
  .filter((pull) => pull.merged);
const authors = people([
  ...commits.flatMap((commit) => commit.authors.nodes.map((author) => author.user)),
  ...pulls.map((pull) => pull.author),
]);
const reviewers = people(
  pulls.flatMap((pull) =>
    pull.reviews.nodes
      .map((review) => review.author)
      .filter((reviewer) => reviewer?.login !== pull.author?.login),
  ),
);
const reporters = people(
  pulls.flatMap((pull) => pull.closingIssuesReferences.nodes.map((issue) => issue.author)),
);
const everyone = people(
  [...authors, ...reviewers, ...reporters].map((mention) => ({ login: mention.slice(1) })),
);
const generated = await request("POST", `/repos/${repository}/releases/generate-notes`, {
  tag_name: release.tag_name,
  ...(base && { previous_tag_name: base }),
});
const newcomers = [...generated.body.matchAll(/^\* @(\S+) made their first contribution in .+$/gm)]
  .filter(([, login]) => isPerson({ login }))
  .map(([line]) => line);

const sections = [];
if (newcomers.length) sections.push(`### New contributors\n\n${newcomers.join("\n")}`);
if (everyone.length) {
  const details = [
    reviewers.length && `* Reviews: ${list.format(reviewers)}`,
    reporters.length && `* Issue reports: ${list.format(reporters)}`,
  ].filter(Boolean);
  const thanks = `Thanks to ${list.format(everyone)} for contributing to this release!`;
  sections.push(["### Contributors", thanks, details.join("\n")].filter(Boolean).join("\n\n"));
}
const start = notes.indexOf(START);
const end = notes.indexOf(END);
const original = (
  start >= 0 && end > start ? notes.slice(0, start) + notes.slice(end + END.length) : notes
).trim();
const body = sections.length
  ? `${original}\n\n${START}\n\n${sections.join("\n\n")}\n\n${END}\n`
  : `${original}\n`;
if (process.env.DRY_RUN) {
  console.log(body);
} else {
  // GitHub drops the tag of a draft when an update does not repeat it.
  const { tag_name } = release;
  await request("PATCH", `/repos/${repository}/releases/${releaseId}`, { tag_name, body });
  console.log(`Thanked ${everyone.length} contributors in ${release.tag_name}`);
}
