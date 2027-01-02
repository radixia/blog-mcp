/**
 * Input validation of the public tools, and how they behave when the upstreams
 * stall, fail or paginate. Run with: node --test index.test.mjs
 *
 * Calls the real tools of index.ts through an in-memory MCP client, so both the
 * schemas and the handlers are exercised. No network: `fetch` is replaced by a
 * stub that records the URLs, and the Cloudflare-only `agents/mcp` base class is
 * replaced by an empty one.
 */
import { registerHooks } from "node:module";
import { before, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

registerHooks({
  resolve: (specifier, context, next) =>
    specifier === "agents/mcp"
      ? { url: "data:text/javascript,export class McpAgent {}", shortCircuit: true }
      : next(specifier, context),
});

const POST = { slug: "a-post", title: "A post", plaintext: "alpha beta gamma" };
const SESSION = { i: 0, day: "Tuesday", time: "09:00", hall: "H", title: "Opening Keynote" };
const CHUNK = { id: 0, s: 0, t: "00:00", x: "alpha beta gamma" };

const defaultUpstream = (url) =>
  Response.json(
    url.pathname.endsWith("/data.json") ? { sessions: [SESSION], chunks: [CHUNK] } : { posts: [POST] },
  );

let urls = [];
let upstream = defaultUpstream; // (url, init) => Response, replaced by single tests
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input)); // normalises dot segments, like the real fetch
  urls.push(url);
  return upstream(url, init);
};

/** A client session of its own. Sessions of one `module` share its caches. */
async function connect({ RadixiaBlogMCP }) {
  const agent = new RadixiaBlogMCP();
  agent.env = { GHOST_URL: "https://ghost.invalid", GHOST_CONTENT_KEY: "test", ISC_BASE: "https://isc.invalid" };
  await agent.init();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const session = new Client({ name: "test", version: "1" });
  await Promise.all([agent.server.connect(serverSide), session.connect(clientSide)]);
  return session;
}

let client;
before(async () => { client = await connect(await import("./index.ts")); });
beforeEach(() => { urls = []; upstream = defaultUpstream; });

/** True when the call was refused, either by the schema or by the handler. */
async function refused(name, args) {
  try {
    return (await client.callTool({ name, arguments: args })).isError === true;
  } catch {
    return true;
  }
}
async function assertRefused(name, args) {
  assert.equal(await refused(name, args), true, `${name} accepted ${JSON.stringify(args).slice(0, 80)}`);
  assert.deepEqual(urls.map(String), [], `${name} reached upstream`);
}
async function accepted(name, args) {
  const res = await client.callTool({ name, arguments: args });
  assert.ok(!res.isError, res.content[0]?.text);
  return res.content[0].text;
}

const words = (n) => Array.from({ length: n }, (_, i) => `w${i}`).join(" ");

for (const tag of ["ai,featured:true", "ai+featured:true", "-ai", "[ai,cloud]", "ai\n", "x".repeat(61)])
  test(`list_posts refuses tag ${JSON.stringify(tag).slice(0, 30)}`, () => assertRefused("list_posts", { tag }));

for (const slug of ["..", ".", "", "a/b", "A Post", "a-post\n", "x".repeat(192)])
  test(`get_post refuses slug ${JSON.stringify(slug).slice(0, 30)}`, () => assertRefused("get_post", { slug }));

for (const name of ["search_posts", "search_conference_transcripts"]) {
  test(`${name} refuses a query over 200 characters`, () => assertRefused(name, { query: "x".repeat(201) }));
  test(`${name} refuses more than 16 terms`, () => assertRefused(name, { query: words(17) }));
  test(`${name} accepts 200 characters and 16 terms`, async () => {
    await accepted(name, { query: "x".repeat(200) });
    await accepted(name, { query: words(16) });
  });
  test(`${name} still finds matches`, async () => {
    assert.match(await accepted(name, { query: "alpha beta" }), /alpha beta gamma/);
  });
}

test("search_conference_transcripts counts phrases as terms, whatever their length", async () => {
  await assertRefused("search_conference_transcripts", { query: '"a"'.repeat(17) });
  await accepted("search_conference_transcripts", { query: `"${words(20)}"` });
  assert.match(await accepted("search_conference_transcripts", { query: '"alpha beta" gamma' }), /alpha beta gamma/);
});

test("get_conference_session refuses a title over 200 characters", () =>
  assertRefused("get_conference_session", { title: "x".repeat(201) }));
test("get_conference_session still finds a session", async () => {
  assert.match(await accepted("get_conference_session", { title: "opening" }), /# Opening Keynote/);
});

test("valid tag and slug reach Ghost unchanged", async () => {
  await accepted("list_posts", { tag: "e-commerce" });
  await accepted("list_posts", {});
  await accepted("get_post", { slug: "there-is-no-magic-in-ai" });
  assert.equal(urls[0].searchParams.get("filter"), "tag:e-commerce");
  assert.equal(urls[1].searchParams.has("filter"), false);
  assert.equal(urls[2].pathname, "/ghost/api/content/posts/slug/there-is-no-magic-in-ai/");
});

/* ---------- Upstreams that stall, fail or paginate ---------- */

let copies = 0;
/** Sessions on a fresh copy of the module, so that its caches start empty. */
async function freshSessions(n = 1) {
  const module = await import(`./index.ts?copy=${++copies}`);
  return Promise.all(Array.from({ length: n }, () => connect(module)));
}
/** Calls a tool and returns { error, text }, without throwing on a tool error. */
async function call(session, name, args = {}) {
  const res = await session.callTool({ name, arguments: args });
  assert.equal(res.content.length, 1);
  assert.equal(res.content[0].type, "text");
  return { error: res.isError === true, text: res.content[0].text };
}

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
/** Moves the fake clock on, letting promises settle at every step. */
async function advance(ms) {
  for (let t = 0; t < ms; t += 500) {
    mock.timers.tick(500);
    await flush();
  }
}
/** Runs `fn` on a fake clock: nothing that needs a timer happens unless advanced. */
const timed = (name, fn) =>
  test(name, { timeout: 10_000 }, async () => {
    const sessions = await freshSessions(2);
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      await fn(...sessions);
    } finally {
      mock.timers.reset();
    }
  });
/** The result of a pending call, or "pending" if it has not settled yet. */
const now = async (promise) => {
  await flush();
  return Promise.race([promise, new Promise((r) => setImmediate(r, "pending"))]);
};

const stalls = {
  "before the headers": (_url, init) =>
    new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal.reason))),
  "in the body": (_url, init) =>
    new Response(new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode("{"));
        init?.signal?.addEventListener("abort", () => c.error(init.signal.reason));
      },
    })),
};

/** A Ghost that, like version 6, never returns more than 100 elements a page. */
const pagedGhost = (key, all) => (url) => {
  const asked = url.searchParams.get("limit");
  const limit = asked === "all" ? 100 : Math.min(Number(asked ?? 15), 100);
  const page = Number(url.searchParams.get("page") ?? 1);
  const pages = Math.max(1, Math.ceil(all.length / limit));
  return Response.json({
    [key]: all.slice((page - 1) * limit, page * limit),
    meta: { pagination: { page, limit, pages, total: all.length, next: page < pages ? page + 1 : null, prev: page > 1 ? page - 1 : null } },
  });
};
const manyPosts = (n) =>
  Array.from({ length: n }, (_, i) => ({ slug: `post-${i + 1}`, title: `Post ${i + 1}`, plaintext: `body needle${i + 1}` }));
const manyTags = (n) =>
  Array.from({ length: n }, (_, i) => ({ slug: `tag-${i + 1}`, name: `Tag ${i + 1}`, count: { posts: 1 } }));

for (const [where, stall] of Object.entries(stalls)) {
  for (const [name, args, answer] of [
    ["search_conference_transcripts", { query: "alpha" }, /alpha beta gamma/],
    ["get_conference_session", { title: "opening" }, /# Opening Keynote/],
    ["get_conference_agenda", {}, /A block/],
    ["search_posts", { query: "alpha" }, /alpha beta gamma/],
  ])
    timed(`${name}: a download stalled ${where} holds only its caller, for a bounded time`, async (slow, other) => {
      const healthy = (url) =>
        url.pathname.endsWith("/agenda.json")
          ? Response.json([{ title: "A block", day: "Tuesday", start: "09:00", end: "", place: "H", type: "Talk", speakers: [], talks: [], single: true }])
          : defaultUpstream(url);
      const signals = [];
      upstream = (url, init) => { signals.push(init?.signal); return stall(url, init); };
      const stalled = call(slow, name, args);
      assert.equal(await now(stalled), "pending");

      upstream = healthy;
      const res = await now(call(other, name, args));
      assert.notEqual(res, "pending", "the other session waits for the stalled download");
      assert.equal(res.error, false, res.text);
      assert.match(res.text, answer);

      await advance(25_000);
      const late = await now(stalled);
      assert.notEqual(late, "pending", "the stalled download has no deadline");
      assert.equal(late.error, true);
      assert.ok(signals.length && signals.every((s) => s?.aborted), "the stalled request is left open");
      assert.match(late.text, /did not answer within \d+ seconds/);
      assert.match((await now(call(slow, name, args))).text, answer);
    });
}

timed("a stalled download is not kept: the same session can try again", async (session) => {
  for (const [name, args] of [["search_conference_transcripts", { query: "alpha" }], ["search_posts", { query: "alpha" }]]) {
    upstream = stalls["before the headers"];
    const stalled = call(session, name, args);
    await advance(25_000);
    assert.equal((await now(stalled)).error, true);
    upstream = defaultUpstream;
    assert.match((await now(call(session, name, args))).text, /alpha beta gamma/);
  }
});

test("a failed corpus download is not cached, a good one is", async () => {
  const [session] = await freshSessions();
  upstream = () => new Response("", { status: 503 });
  assert.equal((await call(session, "search_conference_transcripts", { query: "alpha" })).error, true);
  upstream = defaultUpstream;
  urls = [];
  for (let i = 0; i < 2; i++)
    assert.match((await call(session, "search_conference_transcripts", { query: "alpha" })).text, /alpha beta gamma/);
  assert.equal(urls.length, 1);
});

for (const name of ["list_posts", "list_tags", "get_post"])
  timed(`${name}: a stalled request to Ghost ends`, async (session) => {
    upstream = stalls["before the headers"];
    const stalled = call(session, name, name === "get_post" ? { slug: "a-post" } : {});
    await advance(25_000);
    assert.equal((await now(stalled)).error, true);
  });

timed("get_post says at once, with one request, that no post has the slug", async (session) => {
  upstream = () => Response.json({ errors: [{ type: "NotFoundError" }] }, { status: 404 });
  const res = await now(call(session, "get_post", { slug: "no-such-post" }));
  assert.deepEqual(res, { error: false, text: 'No post with slug "no-such-post".' });
  assert.equal(urls.length, 1);
});

timed("a 404 on anything but a slug is an error, and is not cached", async (session) => {
  for (const [name, args] of [["search_posts", { query: "alpha" }], ["list_posts", {}], ["list_tags", {}]]) {
    upstream = () => new Response("", { status: 404 });
    urls = [];
    assert.deepEqual(await now(call(session, name, args)), { error: true, text: "Ghost API 404" }, name);
    assert.equal(urls.length, 1);
  }
  upstream = defaultUpstream;
  assert.match((await now(call(session, "search_posts", { query: "alpha" }))).text, /alpha beta gamma/);
});

timed("a server error from Ghost is still retried", async (session) => {
  upstream = () => (urls.length < 3 ? new Response("", { status: 502 }) : defaultUpstream(urls[0]));
  const res = call(session, "search_posts", { query: "alpha" });
  await advance(8_000);
  assert.match((await now(res)).text, /alpha beta gamma/);
  assert.equal(urls.length, 3);
});

test("search_posts matches whole words", async () => {
  const [session] = await freshSessions();
  const post = (slug, title, plaintext) => ({ slug, title, plaintext });
  upstream = pagedGhost("posts", [
    post("said", "He said so", "He said the main aim was maintained."),
    post("ai", "On models", "She said that AI, and only (AI), matters."),
    post("citta", "Luoghi", "Le citta\u0300 cambiano. L’intelligenza è qui, perché sì."),
    post("cpp", "Languages", "C++ and node.js on ASP.NET, event-driven."),
  ]);
  const found = async (query) =>
    [...(await call(session, "search_posts", { query, limit: 20 })).text.matchAll(/^slug: (.+)$/gm)].map((m) => m[1]);

  assert.deepEqual(await found("AI"), ["ai"]);
  assert.deepEqual(await found("ai"), ["ai"]);
  // Accents: a letter like any other, composed or not, in either case.
  for (const q of ["città", "citta\u0300", "CITTÀ", "perché", "sì", "intelligenza"])
    assert.deepEqual(await found(q), ["citta"], q);
  for (const q of ["citt", "perch", "rché", "telligenza"]) assert.deepEqual(await found(q), [], q);
  // Punctuation inside or around a word.
  for (const q of ["C++", "node.js", ".NET", "event driven", "event-driven"]) assert.deepEqual(await found(q), ["cpp"], q);
  // Several words: any of them is enough, more matches rank first.
  assert.deepEqual(await found("said AI"), ["ai", "said"]);
  assert.deepEqual(await found("unknown  città"), ["citta"]);
  assert.deepEqual(await found("   "), []);

  const { text } = await call(session, "search_posts", { query: "AI" });
  assert.match(text, /\(relevance: 2\)/);
  // The bonus for the whole query in the title follows the same rule.
  assert.match((await call(session, "search_posts", { query: "languages" })).text, /\(relevance: 11\)/);
});

test("the search_posts excerpt is taken around the whole word", async () => {
  const [session] = await freshSessions();
  upstream = pagedGhost("posts", [{ slug: "p", title: "P", plaintext: `said ${"x ".repeat(200)}then AI` }]);
  assert.match((await call(session, "search_posts", { query: "AI" })).text, /match: ….*then AI…/);
});

test("search_posts and list_tags read every page", async () => {
  const [session] = await freshSessions();
  upstream = pagedGhost("posts", manyPosts(250));
  assert.match((await call(session, "search_posts", { query: "needle250" })).text, /slug: post-250/);
  assert.equal((await call(session, "search_posts", { query: "absent" })).text, 'No posts matching "absent".');
  assert.equal(urls.length, 3); // and the second search used the cache

  upstream = pagedGhost("tags", manyTags(250));
  const lines = (await call(session, "list_tags")).text.split("\n");
  assert.equal(lines.length, 250);
  assert.equal(lines[249], "- Tag 250 (slug: tag-250, 1 posts)");
});

test("search_posts and list_tags say when they stop at the bound, and only then", async () => {
  const [over, exact] = [(await freshSessions())[0], (await freshSessions())[0]];
  upstream = pagedGhost("posts", manyPosts(1001));
  for (const query of ["needle1000", "needle1001"])
    assert.match((await call(over, "search_posts", { query })).text, /only the first 1000 of 1001 posts were searched/i);
  assert.equal(urls.length, 10);
  upstream = pagedGhost("tags", manyTags(1001));
  assert.match((await call(over, "list_tags")).text, /only the first 1000 of 1001 tags were read/i);

  upstream = pagedGhost("posts", manyPosts(1000));
  assert.doesNotMatch((await call(exact, "search_posts", { query: "needle1000" })).text, /only the first/i);
  upstream = pagedGhost("tags", manyTags(1000));
  assert.doesNotMatch((await call(exact, "list_tags")).text, /only the first/i);
});

test("a page that fails is an error, not a shorter answer", async () => {
  const [session] = await freshSessions();
  const ghost = pagedGhost("posts", manyPosts(250));
  upstream = (url) => (url.searchParams.get("page") === "2" ? new Response("", { status: 404 }) : ghost(url));
  assert.deepEqual(await call(session, "search_posts", { query: "needle1" }), { error: true, text: "Ghost API 404" });
  upstream = ghost;
  assert.match((await call(session, "search_posts", { query: "needle250" })).text, /slug: post-250/);
});

for (const name of ["search_posts", "search_conference_transcripts"])
  test(`${name} tells the caller why 17 words are refused`, async () => {
    assert.deepEqual(await call(client, name, { query: words(17) }), {
      error: true,
      text: "Too many search terms: use at most 16.",
    });
  });
