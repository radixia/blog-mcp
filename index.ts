/**
 * Radixia Blog MCP — public, read-only MCP server for blog.radixia.ai
 *
 * Exposes the Ghost blog (via the public Content API) to any MCP client:
 * Claude, Cursor, agents, etc. No write access, no secrets: the Content API
 * key is read-only and public by design.
 *
 * Endpoints:
 *   /mcp                    Streamable HTTP transport (modern clients)
 *   /sse                    SSE transport (legacy clients)
 *   /.well-known/mcp.json   Server card (discovery)
 *   /                       Human-readable info page
 */
import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

interface Env {
  GHOST_URL: string;
  GHOST_CONTENT_KEY: string;
  MCP_OBJECT: DurableObjectNamespace;
  /** Override the ISC corpus base URL (local dev/testing). */
  ISC_BASE?: string;
  /** Override the company.json URL (e.g. point at the preview deploy). */
  COMPANY_URL?: string;
}

interface GhostPost {
  slug: string;
  title: string;
  excerpt?: string;
  custom_excerpt?: string;
  plaintext?: string;
  html?: string;
  published_at?: string;
  reading_time?: number;
  feature_image?: string;
  primary_author?: { name?: string };
  tags?: { name: string; slug: string }[];
  url?: string;
}

/** Runs `work` for at most `ms`. At the deadline the signal aborts its requests,
    bodies included, and the caller gets an error it can act on. */
async function withDeadline<T>(what: string, ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${what} did not answer within ${ms / 1000} seconds. Try again later.`));
      controller.abort();
    }, ms);
  });
  try {
    return await Promise.race([expired, work(controller.signal)]);
  } finally {
    clearTimeout(timer);
  }
}

/* One deadline for everything a tool call asks of Ghost: pages, retries and the
   waits between them (7.5 s before the third attempt). */
const GHOST_DEADLINE_MS = 20_000;
const ghostDeadline = <T>(work: (signal: AbortSignal) => Promise<T>) =>
  withDeadline("Ghost API", GHOST_DEADLINE_MS, work);

class GhostError extends Error {
  status: number;
  constructor(status: number) {
    super(`Ghost API ${status}`);
    this.status = status;
  }
}

const ghostFetch = (env: Env, resource: string, params: Record<string, string> = {}) =>
  ghostDeadline((signal) => ghostRequest(env, resource, params, signal));

async function ghostRequest(env: Env, resource: string, params: Record<string, string>, signal: AbortSignal) {
  const qs = new URLSearchParams({ key: env.GHOST_CONTENT_KEY, ...params });
  const url = `${env.GHOST_URL.replace(/\/$/, "")}/ghost/api/content/${resource}/?${qs}`;
  let lastErr: unknown;
  for (let i = 0; i < 3; i++) {
    let res: Response | undefined;
    try {
      res = await fetch(url, { headers: { "Accept-Version": "v6.0" }, signal });
    } catch (e) {
      if (signal.aborted) throw e;
      lastErr = e;
    }
    // Outside the try, so that the throw below leaves the loop instead of being
    // caught as one more failed attempt.
    if (res) {
      if (res.ok) return res.json();
      lastErr = new GhostError(res.status);
      // A client error will not change on a retry. Only a 429 or a server error
      // is worth the wait below.
      if (res.status < 500 && res.status !== 429) throw lastErr;
    }
    await new Promise((r) => setTimeout(r, 2500 * (i + 1)));
  }
  throw lastErr;
}

/* Ghost 6 returns at most 100 elements a page, also for `limit=all`, so lists are
   read page by page, up to a bound that the answer states when it is reached. */
const GHOST_PAGE_SIZE = 100;
const GHOST_MAX_PAGES = 10;

interface GhostList<T> { items: T[]; total: number; truncated: boolean }

const ghostFetchAll = <T>(env: Env, resource: string, params: Record<string, string>): Promise<GhostList<T>> =>
  ghostDeadline(async (signal) => {
    const items: T[] = [];
    for (let page = 1; ; page++) {
      const data: any = await ghostRequest(
        env, resource, { ...params, limit: String(GHOST_PAGE_SIZE), page: String(page) }, signal,
      );
      items.push(...data[resource]);
      const pagination = data.meta?.pagination;
      const more = Boolean(pagination?.next);
      if (!more || page === GHOST_MAX_PAGES)
        return { items, total: pagination?.total ?? items.length, truncated: more };
    }
  });

/** What to add to an answer built on an incomplete list; empty if it is complete. */
const truncationNote = (list: GhostList<unknown>, what: string) =>
  list.truncated ? `\n\n(Incomplete: only the first ${list.items.length} of ${list.total} ${what}.)` : "";

/* Every post with its plain text, for search_posts. Cached per isolate for a few
   minutes: each search used to download the whole blog from Ghost again, so a
   burst of searches was a burst of full exports against the blog's origin.
   Only a complete download enters the cache, never a pending one: sessions share
   the isolate, and a stalled download must hold nobody but its own caller. The
   price is that searches arriving before the first one ends download it too. */
const ALL_POSTS_TTL_MS = 5 * 60 * 1000;
let allPosts: { at: number; list: GhostList<GhostPost> } | null = null;

async function allPostsWithText(env: Env): Promise<GhostList<GhostPost>> {
  if (allPosts && Date.now() - allPosts.at < ALL_POSTS_TTL_MS) return allPosts.list;
  const list = await ghostFetchAll<GhostPost>(env, "posts", { formats: "plaintext", include: "tags,authors" });
  allPosts = { at: Date.now(), list };
  return list;
}

/** Matches `text` as whole words, ignoring case. `\b` only knows ASCII letters and
    would split "perché", so a word is made of Unicode letters, marks and digits.
    An edge that is punctuation ("C++", ".NET") needs no boundary. Both `text` and
    what it is matched against must be NFC. */
function wholeWords(text: string): RegExp {
  const word = "[\\p{L}\\p{M}\\p{N}]";
  const before = new RegExp(`^${word}`, "u").test(text) ? `(?<!${word})` : "";
  const after = new RegExp(`${word}$`, "u").test(text) ? `(?!${word})` : "";
  return new RegExp(before + text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&") + after, "giu");
}

/* ---------- ISC-HPC 2026 transcript corpus (Radixia Labs) ----------
   Static corpus published by the website at /labs/isc-2026/: 147 auto-caption
   session transcripts, chunked with a one-cue overlap. Cached in memory per
   isolate (~1.9 MB JSON) once downloaded; like the posts above, a pending or
   failed download is never cached. Search UI for humans:
   https://www.radixia.ai/labs/isc-2026-search */
const ISC_BASE = "https://www.radixia.ai/labs/isc-2026";
const ISC_TOOL_URL = "https://www.radixia.ai/labs/isc-2026-search";

interface IscSession { i: number; day: string; time: string; hall: string; title: string }
interface IscChunk { id: number; s: number; t: string; x: string }
interface IscAgendaBlock {
  title: string; day: string; start: string; end: string; place: string; type: string;
  speakers: { n: string; o: string }[]; talks: { si: number; title: string; time: string }[]; single: boolean;
}

const ISC_DEADLINE_MS = 15_000;
let iscDataCache: { sessions: IscSession[]; chunks: IscChunk[] } | null = null;
let iscAgendaCache: IscAgendaBlock[] | null = null;

const iscFetch = <T>(url: string, what: string): Promise<T> =>
  withDeadline(`${what} download`, ISC_DEADLINE_MS, async (signal) => {
    const r = await fetch(url, { signal });
    if (!r.ok) throw new Error(`${what} fetch failed (${r.status})`);
    return r.json();
  });

const iscData = async (base = ISC_BASE) =>
  (iscDataCache ??= await iscFetch<{ sessions: IscSession[]; chunks: IscChunk[] }>(`${base}/data.json`, "ISC corpus"));
const iscAgenda = async (base = ISC_BASE) =>
  (iscAgendaCache ??= await iscFetch<IscAgendaBlock[]>(`${base}/agenda.json`, "ISC agenda"));

const iscSessionLine = (s: IscSession) =>
  [s.title, [s.day, s.time, s.hall].filter(Boolean).join(" · ") || "paper recording"].join(" — ");

/** Chunks carry a one-cue overlap; trim it when stitching a full transcript. */
function iscTrimOverlap(prev: string, cur: string) {
  const max = Math.min(prev.length, cur.length, 400);
  for (let k = max; k >= 5; k--) {
    if (prev.endsWith(cur.slice(0, k))) return cur.slice(k);
  }
  return cur;
}

const ISC_DISCLAIMER =
  "Transcripts are auto-generated captions: names and technical terms may contain recognition errors, so verify quotes against the session recordings. Independent tool, not affiliated with the conference organisers. Timestamps are offsets into each recording. Human-friendly search UI: " +
  ISC_TOOL_URL;

const postCard = (p: GhostPost) =>
  [
    `## ${p.title}`,
    `slug: ${p.slug}`,
    p.published_at ? `date: ${p.published_at.slice(0, 10)}` : null,
    p.primary_author?.name ? `author: ${p.primary_author.name}` : null,
    p.tags?.length ? `tags: ${p.tags.map((t) => t.name).join(", ")}` : null,
    p.reading_time ? `reading time: ${p.reading_time} min` : null,
    `url: https://www.radixia.ai/blog/${p.slug}/`,
    "",
    (p.custom_excerpt || p.excerpt || "").trim(),
  ]
    .filter((l) => l !== null)
    .join("\n");

/* about_radixia serves the company profile from the site's single source of
   truth: company.json, built from the same copy that renders the site pages,
   so it cannot drift. The rendered result is cached in the isolate for ~1h.

   Until the site's go-live, that file is 404 on production (it currently ships
   only on the content-2026-09 preview deploy), so the fetch fails and the
   FALLBACK below is what the tool actually returns for now: the full, current
   profile, not a reduced one. The fetch URL stays the production origin on
   purpose, so the tool flips to the live JSON automatically at go-live with no
   code change. Set COMPANY_URL (env) to aim the fetch at the preview to test. */
const COMPANY_JSON_URL = "https://www.radixia.ai/.well-known/company.json";
const COMPANY_TTL_MS = 60 * 60 * 1000;

/** Full current profile, kept aligned with the site's published copy. Serves
    as the fetch fallback until company.json is live on production. No em dashes.

    Deliberately cites NO per-capability or /about URLs. This text is what we
    serve precisely while the new site is not yet on production, and those paths
    are 404 there until it is: an answer full of dead links costs more
    credibility than one with fewer links. They come back on their own at
    go-live, when the fetch succeeds and company.json supplies them. Only URLs
    that resolve on the CURRENT production site belong here. */
const RADIXIA_FALLBACK = `# Radixia srl

Applied AI and open infrastructure, from first decision to production.

Italian technology company, founded March 2025. Via Ernesto Gragnani 18, 27100 Pavia (PV), Italy.
VAT No. 02987300189 · Contact: info@radixia.ai · Website: https://www.radixia.ai

Four capabilities:
1. AI architecture and validation (assess, design, validate): whether a use case should exist,
   and whether a prototype is safe to put in production.
2. Knowledge and agent systems (retrieval, agents, guardrails): grounded, bounded and
   measurable; includes local and network-isolated (air-gapped) model installs.
3. Open infrastructure and sovereignty (portability, lock-in, sovereignty): open-source options
   across cloud and AI infrastructure, air-gapped systems, local models, and delivery as a
   Huawei Cloud reseller when it fits the case.
4. Community and ecosystem (strategy, presence, governance): choosing which technical
   communities matter, taking part credibly, and creating and running a community for a
   vendor or association. Radixia is a member of the Eclipse Foundation and the Eclipse
   Cloud Interest Group.

Radixia leads architecture, validation and technical decisions. Delivery is direct, with named
specialist partners, or alongside the customer's own team. We do not provide 24/7 operations,
managed services or generic staffing.

Radixia is new; the experience behind it is not. Led by its founder, Marco D'Angelo, who spent
21 years at Microsoft before founding it.

Labs (experiments, labelled as such): https://www.radixia.ai/labs. A search tool over
conference session transcripts, and support for the MetaSophia project (SPAZIO GENESI ETS /
ABAQ) on identifying printmaking techniques in digitised artworks.

Ecosystem: member of the Eclipse Foundation and the Eclipse Cloud Interest Group.

Blog (English, technical): https://www.radixia.ai/blog. AI, agents, MCP, serverless,
open source. Named authors: Marco D'Angelo, Luca Bianchi.`;

let companyProfileCache: { at: number; url: string; text: string } | null = null;

/** Render company.json into ~model-friendly plain facts. No em dashes. */
function renderRadixiaProfile(d: any): string {
  const L: string[] = [];
  L.push(`# ${d.legalName || "Radixia s.r.l."}${d.name ? ` (${d.name})` : ""}`);
  if (d.descriptor) L.push("", d.descriptor);
  const founded = [d.founded ? `Founded ${d.founded}.` : null, d.maturity || null].filter(Boolean).join(" ");
  if (founded) L.push("", founded);
  if (d.url) L.push(`Website: ${d.url}`);

  if (Array.isArray(d.capabilities) && d.capabilities.length) {
    L.push("", "## Capabilities");
    d.capabilities.forEach((c: any, i: number) => {
      L.push(`${i + 1}. ${c.title}${c.summary ? ` (${c.summary})` : ""}`);
      if (c.description) L.push(`   ${c.description}`);
      if (c.url) L.push(`   ${c.url}`);
    });
  }

  const hasOptions = Array.isArray(d.deliveryOptions) && d.deliveryOptions.length;
  if (d.delivery || hasOptions || (Array.isArray(d.doesNotProvide) && d.doesNotProvide.length)) {
    L.push("", "## Delivery");
    if (d.delivery) L.push(d.delivery);
    /* Where work can run, including the Huawei Cloud reseller framing. Kept
       separate from the capability descriptions on purpose: it states how
       delivery happens, not what a capability is. */
    if (hasOptions) L.push(`Delivery options: ${d.deliveryOptions.join("; ")}.`);
    if (Array.isArray(d.doesNotProvide) && d.doesNotProvide.length)
      L.push(`Does not provide: ${d.doesNotProvide.join(", ")}.`);
  }

  const f = d.founder;
  if (f?.name) {
    L.push("", "## Founder");
    L.push([`${f.name}${f.role ? `, ${f.role}` : ""}.`, f.summary].filter(Boolean).join(" "));
    if (f.linkedin) L.push(`LinkedIn: ${f.linkedin}`);
    if (Array.isArray(f.rolesOutsideRadixia) && f.rolesOutsideRadixia.length) {
      L.push("Roles outside Radixia:");
      f.rolesOutsideRadixia.forEach((r: string) => L.push(`- ${r}`));
    }
    if (f.note) L.push(f.note);
  }

  if (d.location || d.legal || d.contact) {
    L.push("", "## Company");
    const loc = d.location;
    if (loc?.address) L.push(`${loc.address}${loc.addressType ? ` (${loc.addressType})` : ""}${loc.country ? `, ${loc.country}` : ""}.`);
    const lg = d.legal;
    if (lg) {
      const bits = [lg.vat && `VAT ${lg.vat}`, lg.rea && `REA ${lg.rea}`, lg.shareCapital && `Share capital ${lg.shareCapital}`].filter(Boolean);
      if (bits.length) L.push(bits.join(" · ") + ".");
    }
    const ct = d.contact;
    if (ct) {
      const bits = [ct.email, ct.form].filter(Boolean);
      if (bits.length) L.push(`Contact: ${bits.join(" · ")}`);
    }
  }

  if ((Array.isArray(d.memberships) && d.memberships.length) || (Array.isArray(d.partners) && d.partners.length)) {
    L.push("", "## Ecosystem");
    if (Array.isArray(d.memberships) && d.memberships.length)
      L.push(`Memberships: ${d.memberships.map((m: any) => `${m.name}${m.relationship ? ` (${m.relationship})` : ""}`).join(", ")}.`);
    if (Array.isArray(d.partners) && d.partners.length)
      L.push(`Partners: ${d.partners.map((p: any) => `${p.name}${p.url ? ` (${p.url})` : ""}`).join(", ")}.`);
  }

  const b = d.blog;
  if (b?.url) {
    L.push("", "## Blog");
    L.push(
      `${b.url}${b.language ? ` (${b.language})` : ""}.` +
        (Array.isArray(b.topics) && b.topics.length ? ` Topics: ${b.topics.join(", ")}.` : "") +
        (Array.isArray(b.authors) && b.authors.length ? ` Authors: ${b.authors.join(", ")}.` : ""),
    );
  }

  if (d.labs) L.push("", "## Labs", d.labs);

  const a = d.agentSurface;
  if (a) {
    const bits = [a.mcp && `MCP ${a.mcp}`, a.serverCard && `server card ${a.serverCard}`, a.llmsTxt && `llms.txt ${a.llmsTxt}`].filter(Boolean);
    if (bits.length) L.push("", "## Agent surface", bits.join(" · ") + ".");
  }

  if (d.updated) L.push("", `(Profile as published on the Radixia site, updated ${d.updated}.)`);
  return L.join("\n");
}

/** Fetch + render the profile, cached ~1h per isolate; fallback on any error. */
async function radixiaProfile(url = COMPANY_JSON_URL): Promise<string> {
  if (companyProfileCache && companyProfileCache.url === url && Date.now() - companyProfileCache.at < COMPANY_TTL_MS)
    return companyProfileCache.text;
  try {
    const res = await fetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) throw new Error(`company.json ${res.status}`);
    const text = renderRadixiaProfile(await res.json());
    companyProfileCache = { at: Date.now(), url, text };
    return text;
  } catch {
    return RADIXIA_FALLBACK; // not cached, so the next call retries
  }
}

/* ---------- Input limits ----------
   The tools are public and unauthenticated, so every free-form input is bounded.
   Kept unexported: workerd expects the named exports of the main module to be
   entrypoints. */
const MAX_QUERY_LENGTH = 200;
const MAX_TITLE_LENGTH = 200; // longest indexed session title: 100
const MAX_SLUG_LENGTH = 191; // Ghost's own column limit
const MAX_TAG_LENGTH = 60;
const MAX_SEARCH_TERMS = 16; // each term scans the whole corpus

/** A Ghost slug. Excludes the filter syntax (`,` `+` `:` leading `-`) and dot segments. */
const slugSchema = (maxLength: number) => z
  .string()
  .max(maxLength)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "must be a slug: lowercase letters, digits and single hyphens");

const tooManyTerms = () => ({
  isError: true,
  content: [{ type: "text" as const, text: `Too many search terms: use at most ${MAX_SEARCH_TERMS}.` }],
});

export class RadixiaBlogMCP extends McpAgent<Env> {
  server = new McpServer({
    name: "Radixia Blog",
    version: "1.1.0",
  });

  async init() {
    this.server.tool(
      "list_posts",
      "List the most recent posts on the Radixia blog (AI, serverless, open source, cloud). Returns title, slug, date, tags and excerpt for each.",
      {
        limit: z.number().min(1).max(50).default(15).describe("How many posts to return"),
        tag: slugSchema(MAX_TAG_LENGTH).optional().describe("Filter by tag slug, e.g. 'ai', 'serverless', 'e-commerce'"),
      },
      async ({ limit, tag }) => {
        const params: Record<string, string> = {
          limit: String(limit),
          include: "tags,authors",
          fields: "title,slug,excerpt,custom_excerpt,published_at,reading_time",
        };
        if (tag) params.filter = `tag:${tag}`;
        const data: any = await ghostFetch(this.env, "posts", params);
        const text = data.posts.map(postCard).join("\n\n---\n\n") || "No posts found.";
        return { content: [{ type: "text", text }] };
      },
    );

    this.server.tool(
      "search_posts",
      "Full-text search across all Radixia blog posts (title, excerpt and body). Use this to find what Radixia has written about a topic, e.g. 'MCP', 'Bedrock', 'event driven'.",
      {
        query: z.string().min(2).max(MAX_QUERY_LENGTH).describe(`Search terms (at most ${MAX_SEARCH_TERMS})`),
        limit: z.number().min(1).max(20).default(5).describe("Max results"),
      },
      async ({ query, limit }) => {
        const terms = query.normalize("NFC").split(/\s+/).filter(Boolean);
        if (terms.length > MAX_SEARCH_TERMS) return tooManyTerms();
        if (!terms.length) return { content: [{ type: "text", text: `No posts matching "${query}".` }] };
        const posts = await allPostsWithText(this.env);
        const note = truncationNote(posts, "posts were searched");
        const words = terms.map(wholeWords);
        const phrase = wholeWords(terms.join(" "));
        const scored = posts.items
          .map((p) => {
            const title = p.title.normalize("NFC");
            const hay = `${title} ${p.custom_excerpt || p.excerpt || ""} ${p.plaintext || ""}`.normalize("NFC");
            const score = words.reduce((s, w) => s + (hay.match(w)?.length ?? 0), 0) + (title.match(phrase) ? 10 : 0);
            return { p, score };
          })
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, limit);
        if (!scored.length)
          return { content: [{ type: "text", text: `No posts matching "${query}".${note}` }] };
        const text = scored
          .map(({ p, score }) => {
            const body = (p.plaintext || "").normalize("NFC");
            const idx = body.search(words[0]);
            const snippet = idx >= 0 ? "…" + body.slice(Math.max(0, idx - 80), idx + 200).replace(/\s+/g, " ") + "…" : "";
            return postCard(p) + (snippet ? `\n\nmatch: ${snippet}` : "") + `\n(relevance: ${score})`;
          })
          .join("\n\n---\n\n") + note;
        return { content: [{ type: "text", text }] };
      },
    );

    this.server.tool(
      "get_post",
      "Read the full text of a Radixia blog post by its slug (get the slug from list_posts or search_posts).",
      { slug: slugSchema(MAX_SLUG_LENGTH).describe("Post slug, e.g. 'there-is-no-magic-in-ai'") },
      async ({ slug }) => {
        const data: any = await ghostFetch(this.env, `posts/slug/${encodeURIComponent(slug)}`, {
          formats: "plaintext",
          include: "tags,authors",
        }).catch((e) => {
          // Only here is a 404 an answer, "no such post"; elsewhere it is a fault.
          if (e instanceof GhostError && e.status === 404) return {};
          throw e;
        });
        const p: GhostPost | undefined = data.posts?.[0];
        if (!p) return { content: [{ type: "text", text: `No post with slug "${slug}".` }] };
        const text = postCard(p) + "\n\n# Full text\n\n" + (p.plaintext || "(empty)");
        return { content: [{ type: "text", text }] };
      },
    );

    this.server.tool(
      "list_tags",
      "List the topic tags used on the Radixia blog, with post counts.",
      {},
      async () => {
        const tags = await ghostFetchAll<any>(this.env, "tags", { include: "count.posts" });
        const text = tags.items
          .filter((t: any) => t.count?.posts > 0)
          .map((t: any) => `- ${t.name} (slug: ${t.slug}, ${t.count.posts} posts)`)
          .join("\n");
        return { content: [{ type: "text", text: (text || "No tags.") + truncationNote(tags, "tags were read") }] };
      },
    );

    this.server.tool(
      "search_conference_transcripts",
      "Full-text search across 147 auto-generated session transcripts from the technical conferences Radixia attends: keynotes, panels, vendor talks, research papers. Returns matching passages with session title, day/time/hall and recording timestamp. Quoted phrases must match exactly.",
      {
        query: z.string().min(2).max(MAX_QUERY_LENGTH).describe(`Search terms (at most ${MAX_SEARCH_TERMS}, a phrase counts as one); wrap exact phrases in double quotes`),
        limit: z.number().min(1).max(25).default(8).describe("Max passages to return"),
      },
      async ({ query, limit }) => {
        const phrases: string[] = [];
        const rest = query.replace(/"([^"]+)"?/g, (_m, p) => { if (p.trim()) phrases.push(p.trim().toLowerCase()); return " "; });
        const terms = rest.toLowerCase().split(/\s+/).filter(Boolean);
        if (phrases.length + terms.length > MAX_SEARCH_TERMS) return tooManyTerms();
        const { sessions, chunks } = await iscData(this.env.ISC_BASE);
        const scored = chunks
          .map((c) => {
            const hay = c.x.toLowerCase();
            if (phrases.some((p) => !hay.includes(p))) return { c, score: 0 };
            let score = phrases.length * 5;
            for (const t of terms) {
              score += (hay.split(t).length - 1) * 2; // exact matches weigh double
              // prefix match so singular/plural and inflections still hit
              // (e.g. "gigafactory" ~ "gigafactories"), min stem length 5
              if (t.length >= 6) score += hay.split(t.slice(0, Math.max(5, t.length - 3))).length - 1;
            }
            return { c, score };
          })
          .filter((x) => x.score > 0 && (terms.length || phrases.length))
          .sort((a, b) => b.score - a.score)
          .slice(0, limit);
        if (!scored.length)
          return { content: [{ type: "text", text: `No transcript passages matched "${query}". ${ISC_DISCLAIMER}` }] };
        const text = scored
          .map(({ c }) => `## ${iscSessionLine(sessions[c.s])} @ ${c.t}\n${c.x}`)
          .join("\n\n---\n\n") + `\n\n(${ISC_DISCLAIMER})`;
        return { content: [{ type: "text", text }] };
      },
    );

    this.server.tool(
      "get_conference_session",
      "Read the full auto-generated transcript of one conference session by (part of) its title. Use search_conference_transcripts or get_conference_agenda first to find session titles.",
      {
        title: z.string().min(3).max(MAX_TITLE_LENGTH).describe("Session title or a distinctive part of it, e.g. 'Opening Keynote' or 'TOP500'"),
      },
      async ({ title }) => {
        const { sessions, chunks } = await iscData(this.env.ISC_BASE);
        const q = title.toLowerCase();
        const s = sessions.find((x) => x.title.toLowerCase() === q) || sessions.find((x) => x.title.toLowerCase().includes(q));
        if (!s) return { content: [{ type: "text", text: `No indexed session matching "${title}". Try get_conference_agenda for the list.` }] };
        const list = chunks.filter((c) => c.s === s.i).sort((a, b) => a.id - b.id);
        const paras: string[] = [];
        for (let i = 0; i < list.length; i++) {
          const raw = i === 0 ? list[i].x : iscTrimOverlap(list[i - 1].x, list[i].x).replace(/^\s+/, "");
          if (raw) paras.push(`[${list[i].t}] ${raw}`);
        }
        const text = `# ${iscSessionLine(s)}\n\n${paras.join("\n\n")}\n\n(${ISC_DISCLAIMER})`;
        return { content: [{ type: "text", text }] };
      },
    );

    this.server.tool(
      "get_conference_agenda",
      "The program of the conference sessions currently indexed: session blocks with times, halls, types and speakers, plus the recorded research-paper talks. Optionally filter by day.",
      {
        day: z.enum(["Tuesday", "Wednesday", "Thursday"]).optional().describe("Conference day to filter"),
      },
      async ({ day }) => {
        const [agenda, { sessions }] = await Promise.all([iscAgenda(this.env.ISC_BASE), iscData(this.env.ISC_BASE)]);
        const blocks = agenda.filter((b) => !day || b.day === day);
        const lines = blocks.map((b) => {
          const head = `- ${b.start}${b.end ? "–" + b.end : ""} · ${b.day} · ${b.place || "?"} · [${b.type}] ${b.title}`;
          const sp = b.speakers?.length ? `\n  speakers: ${b.speakers.map((x) => x.n + (x.o ? ` (${x.o})` : "")).join(", ")}` : "";
          const talks = !b.single && b.talks?.length ? "\n" + b.talks.map((t) => `    · ${t.time ? t.time + " " : ""}${t.title}`).join("\n") : "";
          return head + sp + talks;
        });
        const papers = !day ? sessions.filter((s) => s.day === "Paper session").map((s) => `- [Research Paper] ${s.title}`) : [];
        const text = [
          lines.join("\n") || "(no blocks for that day)",
          papers.length ? `\n## Recorded research-paper talks\n${papers.join("\n")}` : "",
          `\n(${ISC_DISCLAIMER})`,
        ].join("\n");
        return { content: [{ type: "text", text }] };
      },
    );

    this.server.tool(
      "about_radixia",
      "Who is Radixia? Company profile: the four capabilities, leadership, Labs, ecosystem and contacts.",
      {},
      async () => ({ content: [{ type: "text", text: await radixiaProfile(this.env.COMPANY_URL) }] }),
    );
  }
}

const SERVER_CARD = {
  name: "Radixia Blog",
  description:
    "Public, read-only MCP server for the Radixia technical blog (AI, serverless architectures, open source, cloud) and a corpus of conference session transcripts from the events Radixia attends (147 searchable sessions).",
  version: "1.1.0",
  vendor: { name: "Radixia srl", url: "https://www.radixia.ai" },
  endpoints: { streamableHttp: "/mcp", sse: "/sse" },
  capabilities: {
    tools: [
      "list_posts", "search_posts", "get_post", "list_tags", "about_radixia",
      "search_conference_transcripts", "get_conference_session", "get_conference_agenda",
    ],
  },
};

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      return RadixiaBlogMCP.serve("/mcp").fetch(request, env, ctx);
    }
    if (url.pathname === "/sse" || url.pathname === "/sse/message") {
      return RadixiaBlogMCP.serveSSE("/sse").fetch(request, env, ctx);
    }
    // `<streamable-http-url>/server-card` is the location SEP-2127 recommends,
    // relative to the MCP endpoint. The two `.well-known` paths predate it: one is
    // the superseded SEP-1649 form, the other appears in no primary document at
    // all. Both stay, because things are already pointed at them, but the
    // endpoint-relative path is now the canonical one and is what we advertise.
    if (
      url.pathname === "/.well-known/mcp.json" ||
      url.pathname === "/.well-known/mcp/server-card.json" ||
      url.pathname === "/mcp/server-card"
    ) {
      // Server card follows the MCP registry server.json schema (the older
      // "draft/server-card" schema URL no longer resolves); the tool list
      // rides in the _meta extension point.
      const card =
        url.pathname === "/.well-known/mcp/server-card.json" ||
        url.pathname === "/mcp/server-card"
          ? {
              $schema: "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
              name: "ai.radixia/blog",
              title: "Radixia Blog MCP",
              description: SERVER_CARD.description,
              version: SERVER_CARD.version,
              websiteUrl: "https://www.radixia.ai",
              repository: { url: "https://github.com/radixia/blog-mcp", source: "github" },
              remotes: [{ type: "streamable-http", url: `${url.origin}/mcp` }],
              _meta: { "ai.radixia/tools": SERVER_CARD.capabilities.tools },
            }
          : SERVER_CARD;
      return new Response(JSON.stringify(card, null, 2), {
        headers: { "content-type": "application/json", "access-control-allow-origin": "*" },
      });
    }
    if (url.pathname === "/" || url.pathname === "") {
      return new Response(
        `Radixia Blog MCP server\n\nMCP endpoint (Streamable HTTP): ${url.origin}/mcp\nLegacy SSE endpoint: ${url.origin}/sse\nServer card: ${url.origin}/mcp/server-card\n\nTools: list_posts, search_posts, get_post, list_tags, about_radixia,\n       search_conference_transcripts, get_conference_session, get_conference_agenda\nContent sources: https://blog.radixia.ai (Ghost Content API, read-only)\n                 https://www.radixia.ai/labs/isc-2026-search (conference session transcript corpus)\n`,
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }

    // Everything else is genuinely absent, and has to say so.
    //
    // This host used to answer EVERY unmatched path with 200 and the blurb above.
    // That makes it impossible for any client or crawler to tell "this document
    // exists" from "this document does not", and it turns a correct absence into
    // what looks like a malformed document: we publish no OAuth Protected
    // Resource Metadata because this server is public and unauthenticated, and
    // authorization is OPTIONAL under the MCP specification.
    //
    // Our own census measured this host and recorded /mcp/server-card as
    // `not_a_document` — the probe was right, the server was wrong.
    return new Response("Not found\n", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  },
};
