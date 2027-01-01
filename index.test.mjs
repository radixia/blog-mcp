/**
 * Input validation of the public tools. Run with: node --test index.test.mjs
 *
 * Calls the real tools of index.ts through an in-memory MCP client, so both the
 * schemas and the handlers are exercised. No network: `fetch` is replaced by a
 * stub that records the URLs, and the Cloudflare-only `agents/mcp` base class is
 * replaced by an empty one.
 */
import { registerHooks } from "node:module";
import { before, beforeEach, test } from "node:test";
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

let urls = [];
globalThis.fetch = async (input) => {
  const url = new URL(String(input)); // normalises dot segments, like the real fetch
  urls.push(url);
  return Response.json(
    url.pathname.endsWith("/data.json") ? { sessions: [SESSION], chunks: [CHUNK] } : { posts: [POST] },
  );
};

let client;
before(async () => {
  const { RadixiaBlogMCP } = await import("./index.ts");
  const agent = new RadixiaBlogMCP();
  agent.env = { GHOST_URL: "https://ghost.invalid", GHOST_CONTENT_KEY: "test", ISC_BASE: "https://isc.invalid" };
  await agent.init();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "1" });
  await Promise.all([agent.server.connect(serverSide), client.connect(clientSide)]);
});
beforeEach(() => { urls = []; });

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

for (const tag of ["ai,featured:true", "ai+featured:true", "-ai", "[ai,cloud]", "ai\n", "x".repeat(192)])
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
