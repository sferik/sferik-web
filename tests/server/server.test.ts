// Tests for server.js: content negotiation, every resource in every format,
// static files, errors, and the live-data cache. Run with `bun run test:server`.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import os from "node:os";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import type { AddressInfo } from "node:net";
import ajv from "ajv";
import formats from "ajv-formats";
import fs from "node:fs";
import {
  createApp,
  createHost,
  letter,
  memoryStorage,
  asksFor,
  whose,
  negotiate,
  nodeFiles,
  shade,
  wrap,
  stripTags,
  tex,
  pdfResume,
  latexResume,
  type AppOptions,
  type Letter,
} from "../../src/server.ts";
import type { Resume } from "../../src/types.js";
import { stub } from "../support/stub.ts";

const ROOT = path.join(import.meta.dirname, "..", "..");

// The snapshot of downloads and stars, which a daily job refreshes (scripts/snapshot.ts), so the tests read
// what it says rather than say it themselves.
const SNAPSHOT = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "projects.json"), "utf8")) as {
  totalDownloads: number;
  projects: { name: string; downloads: number | null; stars: number | null }[];
};
const snapshot = (name: string) => SNAPSHOT.projects.find((p) => p.name === name)!;
const MULTI = snapshot("multi_json").downloads! + snapshot("multi_xml").downloads!;

interface Got {
  status: number;
  type: string;
  headers: Headers;
  body: string;
  bytes: Buffer;
}
type App = {
  get: (url: string, opts?: { accept?: string; method?: string; headers?: Record<string, string>; body?: string }) => Promise<Got>;
  close: () => Promise<void>;
  origin: string;
};

// Every server a test starts. A test closes its own on its last line, which it
// never reaches if an assertion fails first; then the server would keep the
// run from ending. So whatever is still open when the tests are done is closed.
const servers = new Set<http.Server>();
after(() => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
});

// Start an app on a random port; returns a request helper.
async function serve(options: AppOptions): Promise<App> {
  const server = http.createServer(createApp(options));
  servers.add(server);
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const get: App["get"] = async (url, { accept, method = "GET", headers = {}, body } = {}) => {
    const res = await fetch(base + url, { method, body, headers: { ...headers, ...(accept && { accept }) } });
    const bytes = Buffer.from(await res.arrayBuffer());
    return { status: res.status, type: res.headers.get("content-type") ?? "", headers: res.headers, body: bytes.toString(), bytes };
  };
  return {
    get,
    origin: base,
    close: () => {
      servers.delete(server);
      server.closeAllConnections();
      return new Promise<void>((r) => server.close(() => r()));
    },
  };
}

const JSON_ = "application/json";
const HTML = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"; // what browsers send

// A fake network: responds with fixtures and records requests.
type Fixture = unknown[] | object | number | Error | ((init: RequestInit) => Promise<Response>);
function fakeNet(overrides: Record<string, Fixture> = {}) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fixtures: Record<string, Fixture> = {
    "https://rubygems.org/api/v1/owners/sferik/gems.json": [
      { name: "multi_json", downloads: 2_000_000_000 },
      { name: "multi_xml", downloads: 1_000_000_000 },
      { name: "twitter", downloads: 30_000_000 },
    ],
    "https://github-contributions-api.jogruber.de/v4/sferik?y=last": {
      contributions: [
        { date: "2025-10-01", count: 0, level: 0 }, // a Wednesday: the graph pads Sun–Tue
        { date: "2025-10-02", count: 3, level: 2 },
        { date: "2025-10-03", count: 5, level: 4 },
      ],
    },
    "https://api.github.com/users/sferik/events/public?per_page=100": [
      { type: "WatchEvent", repo: { name: "a/b" } },
      { type: "PushEvent", repo: { name: "sferik/x-ruby" }, payload: { head: "abc1234def5678" }, created_at: "2026-10-01T12:00:00Z" },
    ],
    ...overrides,
  };
  const fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.startsWith("https://api.github.com/repos/")) return Response.json({ stargazers_count: 1234 });
    const body = fixtures[url];
    if (body instanceof Error) throw body;
    if (typeof body === "number") return new Response("", { status: body });
    if (typeof body === "function") return body(init);
    return Response.json(body);
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

// ------------------------------------------------------------ negotiation

describe("asksFor", () => {
  test("is the same for every Accept header that wants the same formats as much", () => {
    const chrome = "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7";
    assert.equal(asksFor(chrome), asksFor(HTML));
    assert.equal(asksFor(undefined), asksFor("*/*"));
    assert.equal(asksFor("Application/JSON"), asksFor("application/json;q=1"));
    assert.notEqual(asksFor("application/json"), asksFor("text/plain"));
    assert.notEqual(asksFor("application/pdf"), asksFor("application/pdf, text/plain;q=0.5"));
  });
});

describe("negotiate", () => {
  test("browsers get html, API clients json, curl text", () => {
    assert.equal(negotiate(HTML), "html");
    assert.equal(negotiate("application/json"), "json");
    assert.equal(negotiate("application/*"), "json");
    assert.equal(negotiate("*/*"), "text");
    assert.equal(negotiate(undefined), "text");
    assert.equal(negotiate("text/plain"), "text");
    assert.equal(negotiate("text/*"), "html");
    assert.equal(negotiate("application/xhtml+xml"), "html");
  });

  test("q-values decide, and nothing acceptable is null", () => {
    assert.equal(negotiate("text/html;q=0.5, application/json"), "json");
    assert.equal(negotiate("application/json;q=0.2, text/plain;q=0.9"), "text");
    assert.equal(negotiate("image/png"), null);
    assert.equal(negotiate("text/html;q=0"), null);
    // A q that's no number is as good as none.
    assert.equal(negotiate("application/json;q=high"), "json");
    assert.equal(negotiate("application/json;q=high, text/plain;q=0.5"), "json");
  });

  test("the most exact thing said of a format is what counts, whatever a wider one says", () => {
    assert.equal(negotiate("text/*;q=0.5, text/html;q=0"), "text");
    assert.equal(negotiate("text/html;q=0, */*"), "text");
    assert.equal(negotiate("*/*, text/plain;q=0"), null); // only text is */*'s, of the three
    assert.equal(negotiate("application/*, application/json;q=0, text/plain;q=0.1"), "text");
    assert.equal(negotiate("text/*;q=0.2, */*;q=0.9, application/json;q=0.5"), "json"); // text is text/*'s, not */*'s
    // Either of a format's own types will do: the one that's wanted more.
    assert.equal(negotiate("text/html;q=0, application/xhtml+xml"), "html");
    assert.notEqual(asksFor("text/*, text/html;q=0"), asksFor("text/*"));
  });

  test("stripTags removes markup and decodes entities", () => {
    assert.equal(stripTags('<a href="x">R&amp;D &lt;3 &quot;q&quot; &#39;s&#39;</a> &gt;'), `R&D <3 "q" 's' >`);
  });

  test("wrap keeps paragraphs and indents", () => {
    assert.deepEqual(wrap("aaa bbb ccc\n\nddd", 8, "  "), ["  aaa", "  bbb", "  ccc", "", "  ddd"]);
  });
});

// -------------------------------------------------------------- offline

describe("offline (snapshots from data/)", () => {
  let app: App;
  before(async () => {
    app = await serve({ offline: true });
  });
  after(() => app.close());

  test("/ in all three formats", async () => {
    const html = await app.get("/", { accept: HTML });
    assert.equal(html.status, 200);
    assert.match(html.type, /^text\/html/);
    assert.match(html.body, /data-page="home"/);
    assert.equal(html.headers.get("vary"), "Accept");

    const json = JSON.parse((await app.get("/", { accept: JSON_ })).body);
    assert.equal(json.profile.name, "Erik Berlin");
    assert.deepEqual(
      json.modules.map((m: { url: string }) => m.url),
      ["/whoami", "/dependency", "/contributions", "/src", "/name", "/talks", "/finger"],
    );

    const text = await app.get("/");
    assert.match(text.type, /^text\/plain/);
    // It opens as the page does: figlet sferik.net, then the motto, as cat .signature.
    const ART = [
      "       __           _ _                 _",
      "  ___ / _| ___ _ __(_) | __  _ __   ___| |_",
      " / __| |_ / _ \\ '__| | |/ / | '_ \\ / _ \\ __|",
      " \\__ \\  _|  __/ |  | |   < _| | | |  __/ |_",
      " |___/_|  \\___|_|  |_|_|\\_(_)_| |_|\\___|\\__|",
    ].join("\n");
    const opening = `sferik@mbp ~> figlet sferik.net\n${ART}\n\nsferik@mbp ~> cat .signature\nI build libraries and tools software engineers depend on.\n\nsferik@mbp ~> whoami\n`;
    assert.equal(text.body.slice(0, opening.length), opening);
    // And its few talks end as they do there, with where the rest are, which all of them don't.
    assert.match(text.body, /\n\nAll talks at sferik\.net\/talks\. Slides are on speakerdeck\.com\/sferik\.\n\nsferik@mbp ~> finger sferik\n/);
    assert.doesNotMatch((await app.get("/talks")).body, /All talks at/);
    for (const line of text.body.split("\n")) assert.ok(line.length <= 80, line);
    assert.match(text.body, /sferik@mbp ~> whoami\nI've spent nearly two decades/);
    assert.match(text.body, /sferik@mbp ~> imgcat ~\/dependency\.webp\n\[A tall, precarious tower/);
    assert.match(text.body, /sferik@mbp ~> ls -t ~\/talks \| head -6\nNov 2015 {2}The Value of Being Lazy/);
    assert.equal(text.headers.get("access-control-allow-origin"), "*");
    for (const line of text.body.split("\n")) assert.ok(line.length <= 80, line);
  });

  test("every module as JSON and text", async () => {
    const whoami = JSON.parse((await app.get("/whoami", { accept: JSON_ })).body);
    assert.equal(whoami.multiDownloads, MULTI);
    assert.ok(whoami.blocks[1].html.includes(`${MULTI.toLocaleString("en-US")} combined downloads`));
    assert.ok(whoami.blocks.every((b: { type: string }) => b.type === "p"));
    const dependency = JSON.parse((await app.get("/dependency", { accept: JSON_ })).body);
    assert.equal(dependency.command, "imgcat ~/dependency.webp");
    assert.equal(dependency.figure.href, "https://xkcd.com/2347/");
    assert.match((await app.get("/dependency")).body, /^\[A tall, precarious tower[^]*\]\nhttps:\/\/xkcd\.com\/2347\/ Adapted from xkcd 2347/);

    const graph = JSON.parse((await app.get("/contributions", { accept: JSON_ })).body);
    assert.equal(graph.live, false);
    assert.equal(graph.lastPush, null);
    assert.ok(graph.total > 0 && graph.longestStreak > 0);
    assert.match((await app.get("/contributions")).body, /^ {4} *\w{3}.*\n {4}[·░▒▓█ ]+\nMon /);
    assert.match((await app.get("/contributions")).body, /On GitHub since 2008\.$/m);

    const src = JSON.parse((await app.get("/src", { accept: JSON_ })).body);
    assert.equal(src.live, false);
    assert.equal(src.total.downloads, SNAPSHOT.totalDownloads);
    assert.equal(src.projects[0].name, "multi_json");
    assert.equal(src.projects.at(-1).name, "rubygems.org");
    assert.equal(src.projects.find((p: { name: string }) => p.name === "tesla").stars, snapshot("tesla").stars);
    const srcText = (await app.get("/src")).body;
    assert.match(srcText, /^multi_json +One interface to every Ruby JSON library\. +\d\.\dB↓ +\d+★$/m);
    assert.match(srcText, /^openai .* [\d.]+M↓/m);
    assert.match(srcText, /^tesla +Ruby client for my car\. +[\d.]+k?↓ +\d+★\nsferik +Ruby client for this website\. +[\d.]+k?↓ +\d+★$/m);
    // Robin and Duel follow SimpleCov, whatever their downloads.
    assert.match(
      srcText,
      /^simplecov .+\nrobin +Fast, reliable background jobs for Ruby\. +[\d.]+k?↓ +\d+★\nduel +Fails CI when a change makes Ruby slower\. +[\d.]+k?↓ +\d+★\nfaraday_middleware /m,
    );
    assert.match(srcText, /^octokit +GitHub API Ruby client\. /m);
    assert.match(srcText, /^rubygems\.org +The Ruby package registry\. +[\d.]+k★$/m);
    assert.match(srcText, /^total +\d\.\dB↓ +\d+\.\dk★$/m);

    assert.equal(JSON.parse((await app.get("/name", { accept: JSON_ })).body).commit, "8c0d698");
    assert.match((await app.get("/name")).body, /^8c0d698 Rename Erik Michaels-Ober to Erik Berlin \(2017\)\nWhen Diana/);

    assert.equal(JSON.parse((await app.get("/talks", { accept: JSON_ })).body).talks.length, 23);
    const talks = (await app.get("/talks")).body;
    assert.match(talks, /^Mar 2011 {2}GUI Programming with MacRuby$/m);
    assert.match(
      talks,
      /^Mar 2015 {2}Secrets to Powerful APIs \(panel\)\n {10}SXSW, Austin\n {10}link: {3}schedule\.sxsw\.com\/2015\/events\/event_IAP35000$/m,
    );
    assert.match(talks, /\nPodcasts:\nFeb 2016 {2}The Crystal Programming Language \(Ruby Rogues, episode 248\)\n {10}topenddevs\.com/);
    // Lines fit in 80 columns, except a URL too long to fit anywhere (it can't be broken).
    for (const line of talks.split("\n")) assert.ok(line.length <= 80 || /^ +(\w+: +)?\S{60,}$/.test(line), line);
    assert.match(talks, /video: {2}youtube\.com\/watch/);

    const finger = JSON.parse((await app.get("/finger", { accept: JSON_ })).body);
    assert.equal(finger.mail, "sferik@gmail.com");
    assert.match((await app.get("/finger")).body, /^Login: sferik +Name: Erik Berlin\nDirectory: \/Users\/sferik +Shell: \/opt\/homebrew\/bin\/fish/);
  });

  test("the resume as JSON Resume, as a man page, and as the page", async () => {
    const r = JSON.parse((await app.get("/resume", { accept: JSON_ })).body);
    assert.equal(r.basics.name, "Erik Berlin");
    assert.equal(r.work[0].name, "One Thing Incorporated");
    const man = (await app.get("/resume")).body;
    assert.match(man, /^SFERIK\(1\) +General Commands Manual +SFERIK\(1\)\n\nNAME\n {7}sferik, Erik Berlin – software engineer/);
    assert.match(man, /\n {7}2011 {7}Fellow, Code for America\n/);
    assert.match(man, /\n {7}2023– {6}Founder, One Thing Incorporated\n/);
    assert.match(man, /\n {18}- Joined through the acquisition/);
    assert.match(man, /more than\s+5 billion\s+combined/);
    assert.match(man, /2013 {7}Coach and mentor: Rails Girls Summer of Code/);
    assert.match(man, /\nPATENTS\n {7}2011 {7}Method and system for creating user based summaries for\n {18}content distribution, US20110153423A1\.\n/);
    for (const line of man.split("\n")) assert.ok(line.length <= 80, line);
    assert.match((await app.get("/resume", { accept: HTML })).body, /data-page="resume"/);
    assert.match((await app.get("/talks", { accept: HTML })).body, /data-page="talks"/);
    assert.match((await app.get("/whoami", { accept: HTML })).body, /data-page="home"/);
  });

  test(".json and .txt suffixes, /index, and trailing slashes", async () => {
    assert.match((await app.get("/resume.json")).type, /^application\/json/);
    assert.match((await app.get("/resume.txt", { accept: JSON_ })).body, /^SFERIK\(1\)/);
    assert.equal(JSON.parse((await app.get("/.json")).body).profile.handle, "sferik");
    assert.match((await app.get("/index", { accept: JSON_ })).body, /"profile"/);
    assert.match((await app.get("/resume/", { accept: JSON_ })).body, /"basics"/);
  });

  test("a path that starts with two slashes is a path, not a host and the path after it", async () => {
    assert.match((await app.get("//", { accept: JSON_ })).body, /"profile"/);
    const whoami = await app.get("//whoami", { accept: JSON_ });
    assert.deepEqual([whoami.status, JSON.parse(whoami.body)], [404, { error: "Not Found", code: "not_found", path: "//whoami" }]);
    assert.equal((await app.get("//example.com/whoami?x=1")).body, "cd: The directory '//example.com/whoami' does not exist\n");
  });

  test("what has live numbers is good for five minutes, and what changes only with a deploy for an hour", async () => {
    const good = async (url: string, accept = JSON_) => (await app.get(url, { accept })).headers.get("cache-control");
    for (const url of ["/", "/index", "/whoami", "/contributions", "/src"]) assert.equal(await good(url), "public, max-age=300", url);
    for (const url of ["/resume", "/dependency", "/name", "/talks", "/finger", "/podcasts"]) assert.equal(await good(url), "public, max-age=3600", url);
    // In every format: the resume's PDF, the contact card, and a suffix's.
    for (const [url, accept] of [
      ["/resume", "application/pdf"],
      ["/finger", "text/vcard"],
      ["/talks.txt", "*/*"],
    ])
      assert.equal(await good(url, accept), "public, max-age=3600", url);
    assert.equal(await good("/", "text/plain"), "public, max-age=300");
    // And the API's description, which is a file of the deploy's.
    assert.equal(await good("/openapi.json"), "public, max-age=3600");
  });

  test("what the API answers says where its description is, and a page doesn't, which says so in its HTML", async () => {
    const DESCRIPTION = '</openapi.json>; rel="service-desc"; type="application/openapi+json"';
    for (const [url, accept] of [
      ["/whoami", JSON_],
      ["/resume", "text/plain"],
      ["/resume", "application/pdf"],
      ["/talks.atom", "*/*"],
      ["/version", JSON_],
      ["/openapi.json", "*/*"],
      ["/.well-known/webfinger?resource=acct:sferik@sferik.net", "*/*"],
      ["/nope", JSON_], // an error too
      ["/whoami", "image/png"],
    ])
      assert.equal((await app.get(url, { accept })).headers.get("link"), DESCRIPTION, `${url} as ${accept}`);
    const page = await app.get("/resume", { accept: HTML });
    assert.equal(page.headers.get("link"), null);
    assert.match(page.body, /<link rel="service-desc" href="\/openapi\.json" type="application\/openapi\+json" \/>/);
    assert.equal((await app.get("/site.css")).headers.get("link"), null);
  });

  test("406 when nothing acceptable", async () => {
    const res = await app.get("/resume", { accept: "image/png" });
    assert.equal(res.status, 406);
    assert.match(res.body, /Try text\/html, application\/json, text\/plain/);
    assert.match((await app.get("/whoami", { accept: "image/png" })).body, /Try text\/html, application\/json, or text\/plain\./);
  });

  test("every response has a strict content security policy and the other security headers", async () => {
    for (const url of ["/", "/site.css", "/whoami.json", "/nope"]) {
      const res = await app.get(url, { accept: url === "/" ? "text/html" : undefined });
      const csp = res.headers.get("content-security-policy")!;
      assert.match(csp, /^default-src 'self'; /);
      assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
      assert.match(csp, /frame-ancestors 'none'/);
      assert.equal(res.headers.get("strict-transport-security"), "max-age=63072000; includeSubDomains; preload");
      assert.equal(res.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
      assert.match(res.headers.get("permissions-policy")!, /camera=\(\), microphone=\(\)/);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.equal(res.headers.get("cross-origin-opener-policy"), "same-origin");
    }
  });

  test("public/_headers, for the files Cloudflare serves without the Worker, has the same security headers", async () => {
    const lines = fs.readFileSync(path.join(ROOT, "public", "_headers"), "utf8").split("\n");
    const everything = lines.slice(lines.indexOf("/*") + 1);
    const rules = everything.slice(0, everything.indexOf("")).map((line) => line.trim().split(": "));
    const { headers } = await app.get("/whoami");
    assert.equal(rules.length, 6);
    for (const [name, value] of rules) assert.equal(headers.get(name), value, name);
    // And the same caching as the Node server gives each kind of file: one where
    // every file exists, since the scripts do only once they're built.
    const built = await serve({ offline: true, files: { ...nodeFiles(ROOT), asset: async () => ({ body: Buffer.from("x") }) } });
    for (const [rule, file] of [
      ["/*.js", "/site.js"],
      ["/*.css", "/site.css"],
      ["/*.js.map", "/site.js.map"],
      ["/*.svg", "/icons.svg"],
      ["/*.png", "/og.png"],
      ["/*.ico", "/favicon.ico"],
      ["/img/*", "/img/dependency.webp"],
      ["/share/*", "/share/standard.flf"],
    ]) {
      const cache = lines[lines.indexOf(rule) + 1].trim();
      assert.equal(cache, `Cache-Control: ${(await built.get(file)).headers.get("cache-control")}`, rule);
    }
    await built.close();
    assert.equal((await app.get("/_headers")).status, 404); // it's not a file to serve
  });

  test("wrangler.jsonc lists every script, style, image, and font for Cloudflare to serve without the Worker", () => {
    const config = fs.readFileSync(path.join(ROOT, "wrangler.jsonc"), "utf8");
    const listed = [...config.matchAll(/"!(\/[^"]+)"/g)].map((m) => m[1]).sort();
    const files = (dir: string, kinds: RegExp) => fs.readdirSync(path.join(ROOT, dir)).filter((name) => kinds.test(name));
    const expected = [
      // What the browser code compiles to, whether or not it has been.
      ...files("src/client", /\.ts$/).flatMap((name) => [`/${name.replace(/\.ts$/, ".js")}`, `/${name.replace(/\.ts$/, ".js.map")}`]),
      ...files("public", /\.(css|svg|png|ico)$/).map((name) => `/${name}`),
      ...files("public/img", /^[^.]/).map((name) => `/img/${name}`),
      ...files("public/share", /^[^.]/).map((name) => `/share/${name}`),
    ].sort();
    assert.deepEqual(listed, expected);
    // None is a pattern: a path that only looks like a file's is the Worker's to answer.
    assert.ok(listed.every((file) => !file.includes("*")));
  });

  test("/resume.json is valid JSON Resume, against the schema it names", async () => {
    // tests/fixtures/resume-schema.json is github.com/jsonresume/resume-schema (MIT) at faeb0ac, the
    // latest schema, which allows sections of your own (like patents and speaking); v1.0.0 doesn't.
    const schema = JSON.parse(fs.readFileSync(path.join(ROOT, "tests", "fixtures", "resume-schema.json"), "utf8"));
    const resume = JSON.parse((await app.get("/resume.json")).body);
    assert.equal(resume.$schema, "https://raw.githubusercontent.com/jsonresume/resume-schema/faeb0ac58e4fb7a1abf3abed3ecd1a5f2e96db9f/schema.json");
    // Both are CommonJS: what they export is the module's default.
    const validator = new ajv.default({ allErrors: true, strict: false });
    formats.default(validator);
    assert.ok(validator.validate(schema, resume), validator.errorsText());
  });

  test("the home page's banner is an h-card, in the HTML itself", async () => {
    const page = (await app.get("/", { accept: "text/html" })).body;
    const card = /<header class="banner h-card" data-profile>[\s\S]*?<\/header>/.exec(page)![0];
    assert.match(card, /<h1 class="p-name sr-only">Erik Berlin<\/h1>/);
    assert.match(card, /<p class="login" data-login aria-hidden="true">&nbsp;<\/p>/);
    // Two commands that have already run: figlet sferik.net, and cat .signature.
    assert.match(
      card,
      /<section class="cmd ran" aria-labelledby="figlet">\n {4}<h2 class="ps1" id="figlet"><span class="prompt" aria-hidden="true">.*<\/span>figlet <span class="arg">sferik\.net<\/span><\/h2>/,
    );
    const art = /<pre class="figlet" aria-hidden="true">([\s\S]*?)<\/pre>/.exec(card)![1].replaceAll("&lt;", "<").split("\n");
    assert.equal(art.length, 5);
    assert.equal(art[0], "       __           _ _                 _");
    assert.equal(art[4], " |___/_|  \\___|_|  |_|_|\\_(_)_| |_|\\___|\\__|");
    assert.ok(art.every((line) => line.length <= 44));
    assert.match(card, /<h2 class="ps1" id="signature">.*cat <span class="arg">\.signature<\/span><\/h2>/);
    assert.match(card, /<div class="out"><p class="p-note">I build libraries and tools software engineers depend on\.<\/p><\/div>/);
    // Where, for the h-card's readers, not the eye.
    assert.match(card, /<data class="p-locality" value="San Francisco"><\/data>\n {2}<data class="p-region" value="California"><\/data>/);
    assert.match(card, /<data class="u-url u-uid" value="https:\/\/sferik\.net\/"><\/data>/);
    assert.match(card, /<data class="p-nickname" value="sferik"><\/data>/);
    assert.match(card, /<data class="u-email" value="mailto:sferik@gmail\.com"><\/data>/);
    // Nothing else in it reads as a property (a class starting p-, u-, dt-, or e-).
    const properties = new Set([...card.matchAll(/class="[^"]*"/g)].flatMap((m) => m[0].slice(7, -1).split(" ")).filter((c) => /^(p|u|dt|e)-/.test(c)));
    assert.deepEqual([...properties].sort(), ["p-locality", "p-name", "p-nickname", "p-note", "p-region", "u-email", "u-uid", "u-url"]);
    // Only the home page has it.
    assert.doesNotMatch((await app.get("/talks", { accept: "text/html" })).body, /h-card/);
  });

  test("each page comes with the JSON it builds itself from, so it needn't ask", async () => {
    const data = async (url: string) => {
      const { body } = await app.get(url, { accept: HTML });
      assert.match(body, /<link rel="modulepreload" href="\/dom\.js" \/>/);
      const json = /<script type="application\/json" id="data">(.*?)<\/script>\n {2}<\/body>/s.exec(body)![1];
      assert.doesNotMatch(json, /</); // nothing in it can end the script
      return JSON.parse(json) as Record<string, unknown>;
    };
    const home = await data("/");
    assert.deepEqual(Object.keys(home), ["/", "/whoami", "/dependency", "/contributions", "/src", "/name", "/talks", "/finger"]);
    // The same as the API's.
    for (const url of Object.keys(home)) assert.deepEqual(home[url], JSON.parse((await app.get(url, { accept: JSON_ })).body), url);
    assert.deepEqual(Object.keys(await data("/talks")), ["/talks"]);
    assert.deepEqual(await data("/resume"), { "/resume": JSON.parse((await app.get("/resume", { accept: JSON_ })).body) });
  });

  test("each page has its text in it, for a reader that doesn't run scripts", async () => {
    for (const url of ["/", "/talks", "/resume"]) {
      const { body } = await app.get(url, { accept: HTML });
      const pre = /<noscript\s*><p>[^<]+<code>curl sferik\.net[\w/]*<\/code> prints:\s*<\/p><pre>(.*?)<\/pre><\/noscript>/s.exec(body)!;
      const text = (await app.get(url)).body;
      assert.equal(pre[1], text.trimEnd().replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;"), url);
    }
    assert.match(
      (await app.get("/", { accept: HTML })).body,
      /<pre>sferik@mbp ~&gt; figlet sferik\.net\n {7}__ [^]*sferik@mbp ~&gt; cat \.signature\n[^]*sferik@mbp ~&gt; whoami\nI've spent nearly two decades/,
    );
  });

  test("a page builds each resource once, for its JSON and its text alike", async () => {
    const files = nodeFiles(ROOT);
    const read: string[] = [];
    const data = (name: string) => (read.push(name), files.data(name));
    const app = await serve({ offline: true, files: { ...files, data } });
    const reads = async (url: string, accept: string, name: string) => {
      read.length = 0;
      await app.get(url, { accept });
      return read.filter((file) => file === name).length;
    };
    assert.equal(await reads("/", HTML, "contributions"), 1);
    assert.equal(await reads("/", "text/plain", "contributions"), 1);
    assert.equal(await reads("/resume", HTML, "resume"), 1);
    assert.equal(await reads("/talks", HTML, "talks"), 2); // and once more for its JSON-LD
    await app.close();
  });

  test("the home page says who it's about, as a schema.org Person with every profile", async () => {
    const { body } = await app.get("/", { accept: HTML });
    const person = JSON.parse(/<script type="application\/ld\+json">(.*?)<\/script>\n {2}<\/head>/s.exec(body)![1]);
    const profile = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "profile.json"), "utf8")) as { profiles: { url: string }[] };
    assert.deepEqual(
      person.sameAs,
      profile.profiles.map((p) => p.url),
    );
    assert.ok(person.sameAs.includes("https://stackoverflow.com/users/209190/sferik")); // one the page had left out
    assert.deepEqual(
      { ...person, sameAs: null },
      {
        "@context": "https://schema.org",
        "@type": "Person",
        name: "Erik Berlin",
        alternateName: ["Erik Michaels-Ober", "sferik"],
        url: "https://sferik.net/",
        jobTitle: "Software Engineer",
        address: { "@type": "PostalAddress", addressLocality: "San Francisco", addressRegion: "California" },
        award: ["Ruby Hero Award (2014)", "Code for America Fellow (2011)"],
        alumniOf: ["Carnegie Mellon University"],
        sameAs: null,
      },
    );
    // Only the home page has it.
    assert.doesNotMatch((await app.get("/resume", { accept: HTML })).body, /"@type":"Person","name"/);
  });

  test("~/.signature is the motto", async () => {
    const res = await app.get("/.signature");
    assert.match(res.type, /^text\/plain/);
    assert.equal(res.body, "I build libraries and tools software engineers depend on.\n");
    // It changes only with a deploy, so it's good for an hour, to a cache and to a client that keeps what it's told.
    assert.equal(res.headers.get("cache-control"), "public, max-age=3600");
  });

  test("responses have ETags, and asking with one gets 304 Not Modified", async () => {
    for (const [url, accept] of [
      ["/site.css", undefined],
      ["/", "text/html"],
      ["/whoami", "application/json"],
      ["/finger", "text/plain"],
    ] as [string, string | undefined][]) {
      const first = await app.get(url, { accept });
      const tag = first.headers.get("etag")!;
      assert.match(tag, /^"[0-9a-f]+-[0-9a-f]+"$/, url);
      const again = await app.get(url, { accept, headers: { "if-none-match": tag } });
      assert.equal(again.status, 304, url);
      assert.equal(again.body, "");
      assert.equal(again.headers.get("etag"), tag);
      // Weakened by a proxy, or one of a list, still matches; another doesn't.
      assert.equal((await app.get(url, { accept, headers: { "if-none-match": `"other", W/${tag}` } })).status, 304);
      assert.equal((await app.get(url, { accept, headers: { "if-none-match": '"other"' } })).status, 200);
    }
    // Different content, different tags; errors have none.
    assert.notEqual((await app.get("/talks", { accept: "text/html" })).headers.get("etag"), (await app.get("/site.css")).headers.get("etag"));
    assert.equal((await app.get("/nope.css")).headers.get("etag"), null);
  });

  test("each page has its own preview card, and its Webmention endpoint", async () => {
    const cards = new Set<string>();
    for (const page of ["/", "/talks", "/resume"]) {
      const html = (await app.get(page, { accept: "text/html" })).body;
      const card = /<meta property="og:image" content="https:\/\/sferik\.net(\/og[\w-]*\.png)" \/>/.exec(html)![1];
      const image = await app.get(card);
      assert.equal(image.status, 200, card);
      assert.match(image.type, /^image\/png/);
      cards.add(card);
      assert.match(html, /<link rel="webmention" href="https:\/\/webmention\.io\/sferik\.net\/webmention" \/>/);
    }
    assert.deepEqual([...cards], ["/og.png", "/og-talks.png", "/og-resume.png"]);
  });

  test("a sitemap of the pages, which robots.txt points to", async () => {
    const sitemap = await app.get("/sitemap.xml");
    assert.match(sitemap.type, /^application\/xml/);
    assert.deepEqual(
      [...sitemap.body.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]),
      ["https://sferik.net/", "https://sferik.net/talks", "https://sferik.net/resume"],
    );
    assert.match((await app.get("/robots.txt")).body, /^Sitemap: https:\/\/sferik\.net\/sitemap\.xml$/m);
  });

  test("the man page refers to talks(7), finger(1), and sferik(3), but the PDF doesn't", async () => {
    const man = (await app.get("/resume", { accept: "text/plain" })).body;
    assert.match(man, /SEE ALSO\n {7}talks\(7\), finger\(1\), sferik\(3\)\n\n {7}sferik\.net, github\.com\/sferik/);
    assert.doesNotMatch((await app.get("/resume.pdf")).bytes.toString("latin1"), /talks\\\(7\\\)/);
  });

  test("the talks page describes each talk as a schema.org event", async () => {
    const html = (await app.get("/talks", { accept: "text/html" })).body;
    const list = JSON.parse(/<script type="application\/ld\+json">(.*?)<\/script>/.exec(html)![1]);
    assert.equal(list["@type"], "ItemList");
    assert.equal(list.itemListElement.length, 23);
    assert.equal(list.itemListElement[0].item.name, "Enumerator::Lazy"); // the newest
    const first = list.itemListElement.find((e: { item: { superEvent: { name: string } } }) => e.item.superEvent.name === "Rails Israel").item;
    assert.equal(first["@type"], "Event");
    assert.equal(first.name, "The Value of Being Lazy, or How I Made OpenStruct 10X Faster");
    assert.equal(first.startDate, "2015-11");
    assert.deepEqual(first.superEvent, { "@type": "Event", name: "Rails Israel" });
    assert.equal(first.location.address, "Tel Aviv");
    assert.equal(first.performer.alternateName, "Erik Michaels-Ober");
    assert.equal(first.recordedIn.url, "https://www.youtube.com/watch?v=6lQeBfSVrpk");
    assert.equal(first.subjectOf.url, "https://speakerdeck.com/sferik/the-value-of-being-lazy");
    // A talk with a page on the event's site has that as its URL.
    const panel = list.itemListElement.find((e: { item: { superEvent: { name: string } } }) => e.item.superEvent.name === "SXSW").item;
    assert.equal(panel.url, "https://schedule.sxsw.com/2015/events/event_IAP35000");
    assert.equal(first.url, undefined);
    // A talk without a video or slides has neither.
    const bare = list.itemListElement.map((e: { item: object }) => e.item).find((t: object) => !("recordedIn" in t) && !("subjectOf" in t));
    assert.ok(bare);
    // Only the talks page has it.
    assert.doesNotMatch((await app.get("/resume", { accept: "text/html" })).body, /"@type":"ItemList"/);
  });

  test("the Node server gzips text for clients that take it", async () => {
    const gz = await serve({ offline: true, compress: true });
    try {
      const page = await gz.get("/", { accept: "text/html", headers: { "accept-encoding": "gzip, br" } });
      assert.equal(page.headers.get("content-encoding"), "gzip");
      assert.equal(page.headers.get("vary"), "Accept, Accept-Encoding");
      assert.match(page.body, /<header class="banner h-card"/); // fetch unzips it
      const tag = page.headers.get("etag")!;
      assert.match(tag, /-gz"$/);
      assert.equal((await gz.get("/", { accept: "text/html", headers: { "accept-encoding": "gzip", "if-none-match": tag } })).status, 304);
      // The resume as a PDF and as LaTeX, too: its pages are plain text inside.
      for (const accept of ["application/pdf", "application/x-latex"])
        assert.equal((await gz.get("/resume", { accept, headers: { "accept-encoding": "gzip" } })).headers.get("content-encoding"), "gzip");
      // Not for clients that don't take it, small bodies, or images.
      assert.equal((await gz.get("/site.css", { headers: { "accept-encoding": "identity" } })).headers.get("content-encoding"), null);
      assert.equal((await gz.get("/.plan", { headers: { "accept-encoding": "gzip" } })).headers.get("content-encoding"), null);
      assert.equal((await gz.get("/og.png", { headers: { "accept-encoding": "gzip" } })).headers.get("content-encoding"), null);
      assert.equal((await gz.get("/site.css", { headers: { "accept-encoding": "gzip" } })).headers.get("vary"), "Accept-Encoding");
    } finally {
      await gz.close();
    }
  });

  test("/version says which commit is deployed, and when", async () => {
    const local = JSON.parse((await app.get("/version")).body);
    assert.deepEqual(local, { commit: null, deployed: null, url: null });
    const deployed = await serve({ offline: true, version: { commit: "6cc43d0aa1b2", deployed: "2026-10-05T21:40:00Z" } });
    try {
      assert.deepEqual(JSON.parse((await deployed.get("/version")).body), {
        commit: "6cc43d0aa1b2",
        deployed: "2026-10-05T21:40:00Z",
        url: "https://github.com/sferik/sferik-web/commit/6cc43d0aa1b2",
      });
    } finally {
      await deployed.close();
    }
  });

  test("WebFinger points @sferik@sferik.net to the Mastodon account", async () => {
    const res = await app.get("/.well-known/webfinger?resource=acct:sferik@sferik.net");
    assert.equal(res.status, 200);
    assert.match(res.type, /^application\/jrd\+json/);
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
    const jrd = JSON.parse(res.body);
    assert.equal(jrd.subject, "acct:sferik@mastodon.social");
    assert.equal(jrd.links.find((l: { rel: string }) => l.rel === "self").href, "https://mastodon.social/users/sferik");
    assert.equal((await app.get("/.well-known/webfinger?resource=acct:SFERIK@sferik.com")).status, 200);
    assert.equal((await app.get("/.well-known/webfinger?resource=acct:someone@sferik.net")).status, 404);
    assert.equal((await app.get("/.well-known/webfinger")).status, 400);
    // What went wrong is in words for curl, and in JSON for a client that asked for WebFinger's own.
    const JRD = "application/jrd+json";
    assert.equal((await app.get("/.well-known/webfinger")).body, "Bad Request: the resource parameter is required\n");
    assert.equal((await app.get("/.well-known/webfinger?resource=acct:someone@sferik.net")).body, "No such account: acct:someone@sferik.net\n");
    const none = await app.get("/.well-known/webfinger", { accept: JRD });
    assert.deepEqual(
      [none.type, JSON.parse(none.body)],
      ["application/json; charset=utf-8", { error: "the resource parameter is required", code: "no_resource" }],
    );
    const other = await app.get("/.well-known/webfinger?resource=acct:someone@sferik.net", { accept: JRD });
    assert.deepEqual([other.status, JSON.parse(other.body)], [404, { error: "No such account: acct:someone@sferik.net", code: "no_account" }]);
  });

  test("the talks as an Atom feed", async () => {
    const res = await app.get("/talks.atom");
    assert.equal(res.status, 200);
    assert.match(res.type, /^application\/atom\+xml/);
    assert.match(res.body, /^<\?xml version="1\.0" encoding="utf-8"\?>\n<feed xmlns="http:\/\/www\.w3\.org\/2005\/Atom">/);
    const entries = res.body.match(/<entry>/g)!;
    assert.equal(entries.length, 23);
    assert.match(res.body, /<title>The Value of Being Lazy, or How I Made OpenStruct 10X Faster<\/title>\n {4}<updated>2015-11-01T00:00:00Z<\/updated>/);
    assert.match(res.body, /<link rel="alternate" type="text\/html" title="Video" href="https:\/\/www\.youtube\.com\/watch\?v=6lQeBfSVrpk"\/>/);
    assert.match(res.body, /<link rel="related" type="text\/html" title="Slides" href="https:\/\/speakerdeck\.com\/sferik\/the-value-of-being-lazy"\/>/);
    assert.match(res.body, /<summary>Rails Israel, Tel Aviv<\/summary>/);
    // A talk's page on the event's site is a link of its own.
    assert.match(res.body, /<link rel="related" type="text\/html" title="Link" href="https:\/\/schedule\.sxsw\.com\/2015\/events\/event_IAP35000"\/>/);
    // A talk with neither slides nor video links to its year on the talks page.
    assert.match(res.body, /href="https:\/\/sferik\.net\/talks#y\d{4}"\/>/);
  });

  test("public static files, and nothing else", async () => {
    const css = await app.get("/site.css");
    assert.match(css.type, /^text\/css/);
    assert.ok(css.headers.get("last-modified"));
    assert.equal(css.headers.get("cache-control"), "no-cache");
    assert.match((await app.get("/.plan")).type, /^text\/plain/);
    const comic = await app.get("/img/dependency.webp");
    assert.match(comic.type, /^image\/webp/);
    assert.equal(comic.headers.get("cache-control"), "public, max-age=86400, stale-while-revalidate=604800"); // it rarely changes
    assert.equal((await app.get("/robots.txt")).headers.get("cache-control"), "public, max-age=300");
    assert.match((await app.get("/og.png")).type, /^image\/png/);
    assert.match((await app.get("/share/standard.flf")).body, /^flf2a/);
    assert.match((await app.get("/robots.txt")).body, /User-agent/);
    for (const hidden of [
      "/server.js",
      "/playwright.config.js",
      "/data/profile.json",
      "/package.json",
      "/tests/server.test.js",
      "/../etc/passwd",
      "/nope.css",
    ]) {
      assert.equal((await app.get(hidden)).status, 404, hidden);
    }
  });

  test("404 in each format", async () => {
    const json = await app.get("/nope", { accept: JSON_ });
    assert.equal(json.status, 404);
    assert.deepEqual(JSON.parse(json.body), { error: "Not Found", code: "not_found", path: "/nope" });
    const html = await app.get("/nope", { accept: HTML });
    assert.match(html.body, /no such file|does not exist/);
    assert.equal((await app.get("/nope")).body, "cd: The directory '/nope' does not exist\n");
    assert.equal((await app.get("/nope", { accept: "image/png" })).status, 404);
    // Each says its body depends on what was asked for.
    for (const res of [json, html, await app.get("/nope")]) assert.equal(res.headers.get("vary"), "Accept");
  });

  test("400 for a path that isn't properly percent-encoded", async () => {
    const res = await app.get("/%E0%A4%A");
    assert.equal(res.status, 400);
    assert.equal(res.body, "Bad Request: the path isn't properly percent-encoded\n");
    const json = await app.get("/%E0%A4%A", { accept: JSON_ });
    assert.deepEqual([json.status, JSON.parse(json.body)], [400, { error: "the path isn't properly percent-encoded", code: "bad_path" }]);
  });

  test("finger as a contact card, for an address book", async () => {
    const card = await app.get("/finger", { accept: "text/vcard" });
    assert.deepEqual([card.status, card.type], [200, "text/vcard; charset=utf-8"]);
    assert.equal(card.headers.get("content-disposition"), 'inline; filename="erik-berlin.vcf"');
    assert.match(card.body, /^BEGIN:VCARD\r\nVERSION:3\.0\r\nN:Berlin;Erik;;;\r\nFN:Erik Berlin\r\nEMAIL;TYPE=INTERNET:sferik@gmail\.com\r\n/);
    assert.match(card.body, /\r\nX-SOCIALPROFILE;TYPE=github:https:\/\/github\.com\/sferik\r\n/);
    assert.ok(card.body.endsWith("\r\nEND:VCARD\r\n"));
    for (const line of card.body.split("\r\n")) assert.ok(line.length <= 75, line); // folded, as vCard asks
    assert.equal((await app.get("/finger.vcf")).body, card.body);
    // Only finger has one, and only for the asking: curl still gets text.
    assert.match((await app.get("/finger")).type, /^text\/plain/);
    assert.equal((await app.get("/whoami", { accept: "text/vcard" })).status, 406);
    assert.equal((await app.get("/whoami.vcf")).status, 404);
    assert.match((await app.get("/finger", { accept: "image/png" })).body, /Try text\/html, application\/json, text\/plain, or text\/vcard\./);
  });

  test("the podcasts alone, which the talks have too", async () => {
    const talks = JSON.parse((await app.get("/talks", { accept: JSON_ })).body) as { podcasts: { title: string; show: string }[] };
    assert.deepEqual(JSON.parse((await app.get("/podcasts", { accept: JSON_ })).body), { command: "ls -lt ~/podcasts", podcasts: talks.podcasts });
    const text = (await app.get("/podcasts")).body;
    assert.ok(text.includes(`${talks.podcasts[0].title} (${talks.podcasts[0].show})\n          `));
    assert.ok((await app.get("/talks")).body.endsWith(`Podcasts:\n${text}`));
  });

  test("HEAD, OPTIONS, and other methods", async () => {
    const head = await app.get("/resume", { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.body, "");
    const options = await app.get("/resume", { method: "OPTIONS" });
    assert.equal(options.status, 204);
    assert.equal(options.headers.get("access-control-allow-origin"), "*");
    assert.equal(options.headers.get("access-control-allow-headers"), "accept, cache-control, if-none-match");
    // And the browser needn't ask again for a day.
    assert.equal(options.headers.get("access-control-max-age"), "86400");
    // A page on another origin may read the ETag, how long to wait, how long a response has been kept already,
    // and where the API's description is.
    assert.equal(head.headers.get("access-control-expose-headers"), "ETag, Retry-After, Age, Link");
    const post = await app.get("/resume", { method: "POST" });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get("allow"), "GET, HEAD, OPTIONS");
    assert.equal(post.body, "Method Not Allowed\n");
    // In JSON, for a client that prefers it, with a code to tell it by.
    const json = await app.get("/resume", { method: "DELETE", accept: JSON_ });
    assert.deepEqual(
      [json.status, json.headers.get("allow"), JSON.parse(json.body)],
      [405, "GET, HEAD, OPTIONS", { error: "Method Not Allowed", code: "method_not_allowed" }],
    );
  });
});

describe("what browsers and scanners ask for by name", () => {
  test("the icons that have to be pictures, and the manifest that lists them, which each page links", async () => {
    const app = await serve({ offline: true });
    const ico = await app.get("/favicon.ico");
    assert.deepEqual([ico.status, ico.type, ico.headers.get("cache-control")], [200, "image/x-icon", "public, max-age=86400, stale-while-revalidate=604800"]);
    assert.deepEqual([...ico.bytes.subarray(0, 6)], [0, 0, 1, 0, 1, 0]); // an icon, with one picture
    assert.equal(ico.bytes.subarray(23, 26).toString(), "PNG"); // which is a PNG, where the header says
    assert.equal(ico.bytes.readUInt32LE(14), ico.bytes.length - 22);
    const manifest = await app.get("/manifest.webmanifest");
    assert.deepEqual([manifest.status, manifest.type], [200, "application/manifest+json; charset=utf-8"]);
    const { icons, start_url: start } = JSON.parse(manifest.body) as { icons: { src: string; type: string }[]; start_url: string };
    assert.equal(start, "/");
    for (const icon of [...icons, { src: "/apple-touch-icon.png", type: "image/png" }]) {
      const res = await app.get(icon.src);
      assert.deepEqual([res.status, res.type], [200, icon.type], icon.src);
    }
    for (const url of ["/", "/talks", "/resume", "/nope"]) {
      const page = (await app.get(url, { accept: HTML })).body;
      assert.ok(page.includes('<link rel="apple-touch-icon" href="/apple-touch-icon.png" />'), url);
      assert.ok(page.includes('<link rel="manifest" href="/manifest.webmanifest" />'), url);
    }
    await app.close();
  });

  test("/.well-known/security.txt says where to report a problem, and to read it again within half a year", async () => {
    const app = await serve({ offline: true, now: () => Date.UTC(2026, 9, 7, 23, 30) });
    const res = await app.get("/.well-known/security.txt");
    assert.deepEqual([res.status, res.type, res.headers.get("access-control-allow-origin")], [200, "text/plain; charset=utf-8", "*"]);
    assert.equal(
      res.body,
      "Contact: mailto:sferik@gmail.com\nExpires: 2027-04-05T00:00:00Z\nCanonical: https://sferik.net/.well-known/security.txt\nPreferred-Languages: en\n",
    );
    await app.close();
  });
});

describe("a deploy's scripts and style", () => {
  const COMMIT = "6cc43d0aa1b2";
  const FOREVER = "public, max-age=31536000, immutable";

  test("are at the commit's URLs, which a page asks for, and are never checked again", async () => {
    const deployed = await serve({ offline: true, version: { commit: COMMIT } });
    for (const url of ["/", "/talks", "/resume", "/nope"]) {
      const page = (await deployed.get(url, { accept: HTML })).body;
      assert.ok(page.includes(`<link rel="stylesheet" href="/v/${COMMIT}/site.css" />`), url);
      assert.ok(page.includes(`<script type="module" src="/v/${COMMIT}/site.js"></script>`), url);
      assert.ok(page.includes(`<link rel="modulepreload" href="/v/${COMMIT}/dom.js" />`), url);
      // Nothing else moves: the icon, the feed, the API's description.
      assert.ok(!page.includes(`/v/${COMMIT}/favicon.svg`) && page.includes('href="/favicon.svg"'), url);
    }
    const css = await deployed.get(`/v/${COMMIT}/site.css`);
    assert.deepEqual([css.status, css.type, css.headers.get("cache-control")], [200, "text/css; charset=utf-8", FOREVER]);
    assert.equal(css.body, (await deployed.get("/site.css")).body);
    // At its own URL, and under a commit that isn't the one deployed, it's checked every time.
    assert.equal((await deployed.get("/site.css")).headers.get("cache-control"), "no-cache");
    assert.equal((await deployed.get("/v/0123abc/site.css")).headers.get("cache-control"), "no-cache");
    // Only scripts and styles are there.
    for (const url of [`/v/${COMMIT}/nope.css`, `/v/${COMMIT}/favicon.svg`, `/v/${COMMIT}/index.html`, `/v/${COMMIT}`]) {
      assert.equal((await deployed.get(url)).status, 404, url);
    }
    await deployed.close();
  });

  test("with no commit, stay where they are, and are checked on every load", async () => {
    const local = await serve({ offline: true });
    const page = (await local.get("/", { accept: HTML })).body;
    assert.ok(page.includes('<link rel="stylesheet" href="/site.css" />'));
    assert.ok(page.includes('<script type="module" src="/site.js"></script>'));
    assert.equal((await local.get("/v/undefined/site.css")).headers.get("cache-control"), "no-cache");
    await local.close();
  });
});

// ------------------------------------------------------------ live data

describe("live data", () => {
  test("uses RubyGems and GitHub, with a token when given", async (t) => {
    stub(t, console, "error", () => {}); // GitHub's own answers aren't stood in for here, so it's asked the other way
    const net = fakeNet();
    const app = await serve({ fetch: net.fetch, token: "secret" });
    const src = JSON.parse((await app.get("/src", { accept: JSON_ })).body);
    assert.equal(src.live, true);
    assert.equal(src.total.downloads, 3_030_000_000);
    assert.equal(src.total.gems, 3);
    assert.equal(src.projects[0].downloads, 2_000_000_000);
    assert.equal(src.projects.find((p: { name: string }) => p.name === "simplecov").downloads, snapshot("simplecov").downloads); // not in the live list: snapshot
    assert.equal(src.projects.find((p: { name: string }) => p.name === "rubygems.org").stars, 1234);
    const github = net.calls.find((c) => c.url.includes("api.github.com"))!;
    assert.equal((github.init.headers as Record<string, string>).authorization, "Bearer secret");

    const whoami = JSON.parse((await app.get("/whoami", { accept: JSON_ })).body);
    assert.equal(whoami.multiDownloads, 3_000_000_000);

    const graph = JSON.parse((await app.get("/contributions", { accept: JSON_ })).body);
    assert.equal(graph.live, true);
    assert.equal(graph.total, 8);
    assert.equal(graph.longestStreak, 2);
    assert.deepEqual(graph.lastPush, { repo: "sferik/x-ruby", sha: "abc1234def5678", at: "2026-10-01T12:00:00Z" });
    const text = (await app.get("/contributions")).body;
    assert.match(text, /^Wed ·$/m);
    assert.match(text, /^Fri █$/m);
    assert.match(text, /On GitHub since 2008 through 2026-10-01 \(sferik\/x-ruby@abc1234\)\./);
    await app.close();
  });

  // What GitHub's one answer has: a calendar, the repositories last pushed to, and each project's stars.
  const REPOS = (JSON.parse(fs.readFileSync(path.join(ROOT, "data", "projects.json"), "utf8")) as { projects: { repo: string | null }[] }).projects.flatMap(
    (p) => p.repo ?? [],
  );
  const commit = (oid: string, committedDate: string) => ({ target: { history: { nodes: [{ oid, committedDate }] } } });
  const answered = (repositories: object[] = [{ nameWithOwner: "sferik/sferik-web", defaultBranchRef: commit("9fe89a4", "2026-10-08T12:36:34Z") }]) => ({
    data: {
      user: {
        contributionsCollection: {
          contributionCalendar: {
            weeks: [{ contributionDays: [{ date: "2026-10-04", contributionCount: 2 }] }, { contributionDays: [{ date: "2026-10-05", contributionCount: 5 }] }],
          },
        },
        repositories: { nodes: repositories },
      },
      ...Object.fromEntries(REPOS.map((_, i) => [`r${i}`, { stargazerCount: 100 + i }])),
    },
  });
  type Graph = { live: boolean; asOf: string; total: number; contributions: { level: number }[]; lastPush: { repo: string; sha: string; at: string } | null };
  type Project = { name: string; stars: number | null };
  const graphOf = async (app: App) => JSON.parse((await app.get("/contributions", { accept: JSON_ })).body) as Graph;
  const projectsOf = async (app: App) => (JSON.parse((await app.get("/src", { accept: JSON_ })).body) as { projects: Project[] }).projects;
  const starsOf = (projects: Project[], name: string) => projects.find((p) => p.name === name)!.stars;

  test("with a token, GitHub is asked once for the contributions, every repository's stars, and the last push", async () => {
    const net = fakeNet({ "https://api.github.com/graphql": async () => Response.json(answered()) });
    const app = await serve({ fetch: net.fetch, token: "secret" });
    const graph = await graphOf(app);
    assert.deepEqual([graph.live, graph.total], [true, 7]);
    // Shaded like any other: GitHub's days come without levels.
    assert.deepEqual(
      graph.contributions.map((d) => d.level),
      [1, 4],
    );
    assert.deepEqual(graph.lastPush, { repo: "sferik/sferik-web", sha: "9fe89a4", at: "2026-10-08T12:36:34Z" });
    const all = await projectsOf(app);
    assert.equal(starsOf(all, "multi_json"), 100 + REPOS.indexOf("sferik/multi_json"));
    assert.equal(starsOf(all, "simplecov"), 100 + REPOS.indexOf("simplecov-ruby/simplecov"));
    // One request, with the token, and no other of GitHub or of the service that reads the profile page.
    const github = net.calls.filter((c) => /github/.test(c.url));
    assert.deepEqual(
      github.map((c) => [c.url, c.init.method, (c.init.headers as Record<string, string>).authorization]),
      [["https://api.github.com/graphql", "POST", "Bearer secret"]],
    );
    // It asks for the calendar, for sferik's latest commit in the repositories last pushed to, and for each
    // repository's stars by owner and name, in order.
    const { query } = JSON.parse(github[0].init.body as string) as { query: string };
    assert.match(
      query,
      /^query \{ user\(login: "sferik"\) \{ contributionsCollection \{ contributionCalendar \{ weeks \{ contributionDays \{ date contributionCount \} \} \} \} repositories\(/,
    );
    assert.ok(
      query.includes(
        "repositories(first: 10, orderBy: {field: PUSHED_AT, direction: DESC}, privacy: PUBLIC, ownerAffiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER])",
      ),
    );
    assert.ok(
      query.includes(
        '{ nodes { nameWithOwner defaultBranchRef { target { ... on Commit { history(first: 1, author: {emails: ["sferik@gmail.com"]}) { nodes { oid committedDate } } } } } } }',
      ),
    );
    assert.ok(query.includes(`r0: repository(owner: "${REPOS[0].split("/")[0]}", name: "${REPOS[0].split("/")[1]}") { stargazerCount }`));
    assert.ok(
      query.endsWith(`r${REPOS.length - 1}: repository(owner: "${REPOS.at(-1)!.split("/")[0]}", name: "${REPOS.at(-1)!.split("/")[1]}") { stargazerCount } }`),
    );
    await app.close();
  });

  test("the last push is sferik's latest commit among the repositories, whichever has it", async () => {
    const repositories = [
      { nameWithOwner: "railsadminteam/rails_admin", defaultBranchRef: commit("e24946d", "2016-01-03T21:08:03Z") }, // pushed to last, by someone else
      { nameWithOwner: "sferik/sferik-web", defaultBranchRef: commit("9fe89a4", "2026-10-08T12:36:34Z") },
      { nameWithOwner: "sferik/sferik-ruby", defaultBranchRef: commit("60844d1", "2026-10-08T12:49:27Z") },
      { nameWithOwner: "fastruby/fast-ruby", defaultBranchRef: { target: { history: { nodes: [] } } } }, // none of his
      { nameWithOwner: "sferik/empty", defaultBranchRef: null }, // nothing in it
      { nameWithOwner: "sferik/x-ruby", defaultBranchRef: commit("5edf015", "2026-10-06T18:16:46Z") },
    ];
    const net = fakeNet({ "https://api.github.com/graphql": async () => Response.json(answered(repositories)) });
    const app = await serve({ fetch: net.fetch, token: "secret" });
    assert.deepEqual((await graphOf(app)).lastPush, { repo: "sferik/sferik-ruby", sha: "60844d1", at: "2026-10-08T12:49:27Z" });
    await app.close();
    // With no commit of his among them, the events are asked, as without a token: and nothing else is.
    const none = fakeNet({ "https://api.github.com/graphql": async () => Response.json(answered(repositories.slice(3, 5))) });
    const quiet = await serve({ fetch: none.fetch, token: "secret" });
    const graph = await graphOf(quiet);
    assert.deepEqual([graph.total, graph.lastPush?.sha], [7, "abc1234def5678"]);
    assert.deepEqual(
      none.calls
        .map((c) => c.url)
        .filter((url) => /github/.test(url))
        .sort(),
      ["https://api.github.com/graphql", "https://api.github.com/users/sferik/events/public?per_page=100"],
    );
    await quiet.close();
  });

  test("with a token, each is asked for the other way when GitHub's one answer fails, which is said once", async (t) => {
    const said: unknown[][] = [];
    stub(t, console, "error", (...args: unknown[]) => void said.push(args));
    for (const [answer, why] of [
      [{ errors: [{ message: "rate limited" }] }, "rate limited"],
      [{}, "no data"],
      [{ data: null, errors: [{ message: "rate limited" }] }, "rate limited"],
      [{ data: { user: null } }, "no calendar"],
      [{ data: { user: { contributionsCollection: null } }, errors: [{ message: "forbidden" }] }, "forbidden"], // some of an answer, without the calendar
    ] as const) {
      said.length = 0;
      const net = fakeNet({ "https://api.github.com/graphql": async () => Response.json(answer) });
      const app = await serve({ fetch: net.fetch, token: "secret" });
      const graph = await graphOf(app);
      assert.deepEqual([graph.live, graph.total, graph.lastPush?.sha], [true, 8, "abc1234def5678"]); // the other service's fixture, and the events'
      assert.equal(starsOf(await projectsOf(app), "multi_json"), 1234); // a request each
      assert.equal(net.calls.filter((c) => c.url === "https://api.github.com/graphql").length, 1);
      assert.deepEqual(
        said.map(([what, err]) => [what, String(err)]),
        [["GitHub, with the token:", `Error: GitHub: ${why}`]],
      );
      await app.close();
    }
  });

  test("with a token, what GitHub answers is used when it can't answer it all, and what it couldn't is said", async (t) => {
    const said: unknown[][] = [];
    stub(t, console, "error", (...args: unknown[]) => void said.push(args));
    // An organization that turns the token away: its repositories are null, wherever they are in the answer.
    const forbidden = "The 'lostisland' organization forbids access via a fine-grained personal access tokens";
    const at = REPOS.indexOf("lostisland/faraday_middleware");
    const whole = answered([null as unknown as object, { nameWithOwner: "sferik/sferik-web", defaultBranchRef: commit("9fe89a4", "2026-10-08T12:36:34Z") }]);
    const answer = { data: { ...whole.data, [`r${at}`]: null }, errors: [{ message: forbidden }, { message: forbidden }] };
    const net = fakeNet({ "https://api.github.com/graphql": async () => Response.json(answer) });
    const app = await serve({ fetch: net.fetch, token: "secret" });
    const graph = await graphOf(app);
    assert.deepEqual([graph.total, graph.lastPush?.sha], [7, "9fe89a4"]);
    const all = await projectsOf(app);
    // The project whose stars it couldn't say keeps the snapshot's, and the rest have theirs.
    assert.deepEqual(
      [starsOf(all, "faraday_middleware"), starsOf(all, "multi_json")],
      [snapshot("faraday_middleware").stars, 100 + REPOS.indexOf("sferik/multi_json")],
    );
    assert.deepEqual(
      net.calls.filter((c) => /github/.test(c.url)).map((c) => c.url),
      ["https://api.github.com/graphql"],
    );
    assert.deepEqual(said, [["GitHub, with the token, answered only in part:", forbidden]]);
    await app.close();
    // Without the repositories last pushed to, the last push is asked for the other way.
    const pushless = { data: { ...whole.data, user: { ...whole.data.user, repositories: null } }, errors: [{ message: forbidden }] };
    const other = await serve({ fetch: fakeNet({ "https://api.github.com/graphql": async () => Response.json(pushless) }).fetch, token: "secret" });
    assert.equal((await graphOf(other)).lastPush?.sha, "abc1234def5678");
    await other.close();
  });

  test("/status says when GitHub last answered with the token, and what went wrong when it doesn't", async (t) => {
    stub(t, console, "error", () => {});
    const statusOf = async (app: App) => {
      const res = await app.get("/status");
      assert.deepEqual(
        [res.status, res.type, res.headers.get("cache-control"), res.headers.get("access-control-allow-origin")],
        [200, "application/json; charset=utf-8", "public, max-age=300", "*"],
      );
      return (JSON.parse(res.body) as { github: unknown }).github;
    };
    // A load goes on after the request that set it off has been answered, and
    // /status says what became of it only once it's done. So this waits for
    // that, a second at most, before it says what /status does.
    const settledOf = async (app: App, expected: unknown) => {
      for (let tries = 0; tries < 200; tries++) {
        if (isDeepStrictEqual(await statusOf(app), expected)) break;
        await new Promise((r) => setTimeout(r, 5));
      }
      return statusOf(app);
    };
    // Without a token, GitHub is never asked with one.
    const anonymous = await serve({ fetch: fakeNet().fetch });
    await graphOf(anonymous);
    assert.deepEqual(await statusOf(anonymous), { asked: null, answered: null, error: null });
    await anonymous.close();

    let clock = Date.parse("2026-10-08T12:00:00.250Z");
    let answer: () => Response = () => Response.json(answered());
    const app = await serve({ fetch: fakeNet({ "https://api.github.com/graphql": async () => answer() }).fetch, token: "secret", now: () => clock });
    // Asking is what loads the numbers here, so GitHub has been asked by the time this says.
    assert.deepEqual(await statusOf(app), { asked: "2026-10-08T12:00:00Z", answered: "2026-10-08T12:00:00Z", error: null });
    // The token expires. The numbers still come, the other way: only this says that they do.
    answer = () => new Response("", { status: 401 });
    clock += 3600e3;
    await graphOf(app); // sends what it had, and loads again
    const failed = { asked: "2026-10-08T13:00:00Z", answered: "2026-10-08T12:00:00Z", error: "https://api.github.com/graphql: 401" };
    assert.deepEqual(await settledOf(app, failed), failed);
    assert.equal((await graphOf(app)).live, true);
    // And when it answers again, nothing is wrong.
    answer = () => Response.json(answered());
    clock += 3600e3;
    await graphOf(app);
    const again = { asked: "2026-10-08T14:00:00Z", answered: "2026-10-08T14:00:00Z", error: null };
    assert.deepEqual(await settledOf(app, again), again);
    await app.close();
  });

  test("/status says when each live value was last loaded, the stars and the last push too", async (t) => {
    stub(t, console, "error", () => {});
    const loadedOf = async (app: App) => (JSON.parse((await app.get("/status")).body) as { loaded: Record<string, string | null> }).loaded;
    const never = { gems: null, stars: null, contributions: null, push: null };
    // Offline, nothing is ever loaded.
    const offline = await serve({ offline: true });
    assert.deepEqual(await loadedOf(offline), never);
    await offline.close();

    // Asking loads each one, where they're loaded when they're asked for: none is unloaded for want of asking.
    let clock = Date.parse("2026-10-08T12:00:00.250Z");
    let stars = 200;
    const net = fakeNet({ "https://api.github.com/users/sferik/events/public?per_page=100": () => new Response("", { status: stars }) });
    const starred = (async (input: string | URL | Request, init?: RequestInit) =>
      String(input).startsWith("https://api.github.com/repos/") && stars !== 200
        ? new Response("", { status: stars })
        : net.fetch(input, init)) as typeof globalThis.fetch;
    const app = await serve({ fetch: starred, now: () => clock });
    // The last push has never loaded (GitHub's events have failed from the start), which this alone says.
    assert.deepEqual(await loadedOf(app), { gems: "2026-10-08T12:00:00Z", stars: "2026-10-08T12:00:00Z", contributions: "2026-10-08T12:00:00Z", push: null });
    // Six hours on, the stars are due again, and GitHub won't count them: they're what they were, as of then.
    stars = 403;
    clock += 6 * 3600e3;
    await loadedOf(app); // sends what it had, and loads again
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(await loadedOf(app), { gems: "2026-10-08T18:00:00Z", stars: "2026-10-08T12:00:00Z", contributions: "2026-10-08T18:00:00Z", push: null });
    await app.close();

    // With a store, a refresh notes when it loaded each, and the requests that read it say so.
    const saved = new Map<string, unknown>();
    const store = { get: async (key: string) => saved.get(key), put: async (key: string, value: unknown) => void saved.set(key, value) };
    const reader = await serve({ fetch: () => assert.fail("a request asked"), store });
    assert.deepEqual(await loadedOf(reader), never);
    const refresher = await serve({ fetch: fakeNet().fetch, store, refresh: true, now: () => Date.parse("2026-10-08T12:15:00Z") });
    await refresher.get("/src", { accept: JSON_ });
    await refresher.close();
    assert.deepEqual(await loadedOf(reader), { gems: "2026-10-08T12:15:00Z", stars: "2026-10-08T12:15:00Z", contributions: null, push: null });
    await reader.close();
  });

  test("numbers that are loaded again, and haven't changed, are the same response until the hour does", async () => {
    const saved = new Map<string, unknown>();
    const store = { get: async (key: string) => saved.get(key), put: async (key: string, value: unknown) => void saved.set(key, value) };
    const refresh = async (at: string) => {
      const app = await serve({ fetch: fakeNet().fetch, store, refresh: true, now: () => Date.parse(at) });
      await graphOf(app);
      await app.close();
    };
    const reader = await serve({ fetch: () => assert.fail("a request asked"), store, now: () => Date.parse("2026-10-08T13:10:00Z") });
    await refresh("2026-10-08T12:15:07Z");
    const first = await reader.get("/contributions", { accept: JSON_ });
    assert.equal((JSON.parse(first.body) as Graph).asOf, "2026-10-08T12:00:00Z");
    // A quarter of an hour on, they're loaded again, and are what they were: so is what says them.
    await refresh("2026-10-08T12:30:09Z");
    const again = await reader.get("/contributions", { accept: JSON_, headers: { "if-none-match": first.headers.get("etag")! } });
    assert.deepEqual([again.status, again.body], [304, ""]);
    // In the next hour, they're as of that.
    await refresh("2026-10-08T13:00:02Z");
    const next = await reader.get("/contributions", { accept: JSON_, headers: { "if-none-match": first.headers.get("etag")! } });
    assert.deepEqual([next.status, (JSON.parse(next.body) as Graph).asOf], [200, "2026-10-08T13:00:00Z"]);
    await reader.close();
  });

  test("with a store, a refresh notes what became of asking GitHub with the token, for the requests that read it", async (t) => {
    stub(t, console, "error", () => {});
    const saved = new Map<string, unknown>();
    const store = { get: async (key: string) => saved.get(key), put: async (key: string, value: unknown) => void saved.set(key, value) };
    const statusOf = async () => {
      const reader = await serve({ fetch: () => assert.fail("a request asked"), store, token: "secret" });
      const { github } = JSON.parse((await reader.get("/status")).body) as { github: unknown };
      await reader.close();
      return github;
    };
    const refresh = async (answer: Response, at: string) => {
      const app = await serve({
        fetch: fakeNet({ "https://api.github.com/graphql": async () => answer }).fetch,
        store,
        refresh: true,
        token: "secret",
        now: () => Date.parse(at),
      });
      await graphOf(app);
      await app.close();
    };
    assert.deepEqual(await statusOf(), { asked: null, answered: null, error: null });
    await refresh(new Response("", { status: 401 }), "2026-10-08T11:45:00Z");
    assert.deepEqual(await statusOf(), { asked: "2026-10-08T11:45:00Z", answered: null, error: "https://api.github.com/graphql: 401" }); // it never has
    await refresh(Response.json(answered()), "2026-10-08T12:00:00Z");
    assert.deepEqual(await statusOf(), { asked: "2026-10-08T12:00:00Z", answered: "2026-10-08T12:00:00Z", error: null });
    await refresh(Response.json({ errors: [{ message: "Bad credentials" }] }), "2026-10-08T12:15:00Z");
    assert.deepEqual(await statusOf(), { asked: "2026-10-08T12:15:00Z", answered: "2026-10-08T12:00:00Z", error: "GitHub: Bad credentials" });
  });

  test("GitHub's one answer is for whatever asks within a minute, and is given three times as long as another request", async () => {
    let clock = 0;
    let asked = 0;
    const net = fakeNet({ "https://api.github.com/graphql": async () => (asked++, Response.json(answered())) });
    const app = await serve({ fetch: net.fetch, token: "secret", now: () => clock });
    await graphOf(app);
    await projectsOf(app);
    assert.equal(asked, 1);
    // The last push is due again in five minutes: by then it's another request, which the rest aren't due for.
    clock += 5 * 60e3;
    await graphOf(app);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(asked, 2);
    await app.close();

    // An answer that takes twice as long as another request may is still in time.
    const slow = (ms: number) => (init: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(Response.json(answered())), ms);
        init.signal!.addEventListener("abort", () => (clearTimeout(timer), reject(new Error("timeout"))));
      });
    const patient = await serve({ fetch: fakeNet({ "https://api.github.com/graphql": slow(60) }).fetch, token: "secret", timeout: 30 });
    assert.equal((await graphOf(patient)).total, 7);
    await patient.close();
  });

  test("without a token, GitHub's one request isn't made: the stars come in a request each, keeping those that answer", async () => {
    // Without a token, a request each; one that fails leaves its snapshot.
    const some = fakeNet({});
    const fetch = (async (input: string | URL | Request, init?: RequestInit) =>
      String(input) === "https://api.github.com/repos/sferik/multi_json"
        ? new Response("", { status: 404 })
        : some.fetch(input, init)) as typeof globalThis.fetch;
    const partial = await serve({ fetch });
    const mixed = await projectsOf(partial);
    assert.deepEqual([starsOf(mixed, "multi_json"), starsOf(mixed, "multi_xml")], [snapshot("multi_json").stars, 1234]);
    assert.equal(some.calls.filter((c) => c.url.startsWith("https://api.github.com/repos/")).length, REPOS.length - 1);
    await graphOf(partial);
    assert.equal(
      some.calls.some((c) => c.url.endsWith("/graphql")),
      false,
    );
    await partial.close();

    // None answering leaves every snapshot.
    const none = await serve({ fetch: (async () => new Response("", { status: 403 })) as typeof globalThis.fetch });
    assert.equal(starsOf(await projectsOf(none), "multi_xml"), snapshot("multi_xml").stars);
    await none.close();
  });

  test("falls back to snapshots when services fail or time out", async () => {
    const hang = (init: RequestInit) => new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("timeout"))));
    const net = fakeNet({
      "https://rubygems.org/api/v1/owners/sferik/gems.json": 503,
      "https://github-contributions-api.jogruber.de/v4/sferik?y=last": new Error("down"),
      "https://api.github.com/users/sferik/events/public?per_page=100": hang,
    });
    const app = await serve({ fetch: net.fetch, timeout: 20 });
    const src = JSON.parse((await app.get("/src", { accept: JSON_ })).body);
    assert.equal(src.total.downloads, SNAPSHOT.totalDownloads);
    const graph = JSON.parse((await app.get("/contributions", { accept: JSON_ })).body);
    assert.equal(graph.live, false);
    // As of the day of each snapshot.
    const data = (name: string) => JSON.parse(fs.readFileSync(path.join(ROOT, "data", `${name}.json`), "utf8"));
    assert.equal(src.asOf, `${data("projects").snapshot}T00:00:00Z`);
    assert.equal(graph.asOf, `${data("contributions").contributions.at(-1).date}T00:00:00Z`);
    assert.equal(graph.lastPush, null);
    // Asking again before the next refresh is due also gets the snapshot.
    const again = await app.get("/contributions", { accept: JSON_ });
    assert.equal(again.status, 200);
    assert.equal(JSON.parse(again.body).live, false);
    await app.close();
  });

  test("with a store, requests only read it, and a refresh loads and saves, keeping the old value when a load fails", async (t) => {
    const said: unknown[][] = [];
    stub(t, console, "error", (...args: unknown[]) => void said.push(args));
    const saved = new Map<string, unknown>([["gems", { multi_json: 1, multi_xml: 0 }]]);
    const store = { get: async (key: string) => saved.get(key), put: async (key: string, value: unknown) => void saved.set(key, value) };
    const net = fakeNet({
      "https://rubygems.org/api/v1/owners/sferik/gems.json": [
        { name: "multi_json", downloads: 2 },
        { name: "multi_xml", downloads: 0 },
      ],
    });

    const reader = await serve({ fetch: net.fetch, store });
    assert.equal(JSON.parse((await reader.get("/whoami", { accept: JSON_ })).body).multiDownloads, 1);
    assert.equal(net.calls.length, 0); // never fetched during a request
    await reader.close();

    const refresher = await serve({ fetch: net.fetch, store, refresh: true, now: () => Date.parse("2026-10-06T20:14:30.500Z") });
    await refresher.get("/whoami", { accept: JSON_ });
    assert.deepEqual(saved.get("gems"), { multi_json: 2, multi_xml: 0 });
    await refresher.close();
    // It notes when, which is what the numbers are as of: to the hour. They're live for two hours after it loaded them.
    let clock = Date.parse("2026-10-06T22:14:30.499Z");
    const later = await serve({ fetch: net.fetch, store, now: () => clock });
    const src = async () => {
      const { asOf, live } = JSON.parse((await later.get("/src", { accept: JSON_ })).body) as { asOf: string; live: boolean };
      return [asOf, live];
    };
    assert.deepEqual(await src(), ["2026-10-06T20:00:00Z", true]);
    clock += 1; // every refresh since has failed: they're what was last known
    assert.deepEqual(await src(), ["2026-10-06T20:00:00Z", false]);
    await later.close();
    assert.equal(said.length, 0); // and nothing has failed yet

    const failing = await serve({ fetch: fakeNet({ "https://rubygems.org/api/v1/owners/sferik/gems.json": 503 }).fetch, store, refresh: true });
    assert.equal(JSON.parse((await failing.get("/whoami", { accept: JSON_ })).body).multiDownloads, 2);
    assert.deepEqual(saved.get("gems"), { multi_json: 2, multi_xml: 0 });
    assert.equal(JSON.parse((await failing.get("/src", { accept: JSON_ })).body).asOf, "2026-10-06T20:00:00Z"); // still when it last loaded
    await failing.close();
    // And it says what it couldn't load, which nothing else would.
    assert.deepEqual(
      said.filter(([what]) => what === "couldn't refresh gems:").map(([, err]) => String(err)),
      Array<string>(2).fill("Error: https://rubygems.org/api/v1/owners/sferik/gems.json: 503"),
    );
  });

  test("projects are sorted by downloads, with related ones listed together", async () => {
    const app = await serve({ offline: true });
    const names = (JSON.parse((await app.get("/src", { accept: JSON_ })).body) as { projects: { name: string }[] }).projects.map((p) => p.name);
    assert.deepEqual(names.slice(0, 3), ["multi_json", "multi_xml", "simplecov"]);
    assert.equal(names.indexOf("nba"), names.indexOf("mlb") + 1);
    assert.equal(names.indexOf("minitest-memory"), names.indexOf("minitest-strict") + 1);
    assert.deepEqual(names.slice(names.indexOf("twitter"), names.indexOf("twitter") + 3), ["twitter", "x", "x-cli"]);
    assert.deepEqual(names.slice(names.indexOf("oauth2"), names.indexOf("oauth2") + 3), ["oauth2", "simple_oauth", "omniauth"]);
    await app.close();
  });

  test("a gem without a repository has no stars, in the JSON, the text, or the total", async (t) => {
    const files = nodeFiles(ROOT);
    const lone = {
      name: "lone",
      url: "https://example.com/lone",
      description: "A gem without a repository.",
      gem: "lone",
      repo: null,
      downloads: 5000,
      stars: null,
    };
    const app = await serve({
      offline: true,
      files: {
        ...files,
        data: async (name) => {
          const data = (await files.data(name)) as { projects: unknown[] };
          return name === "projects" ? { ...data, projects: [...data.projects, lone] } : data;
        },
      },
    });
    t.after(() => app.close());
    const src = JSON.parse((await app.get("/src", { accept: JSON_ })).body) as { projects: { name: string; stars: number | null }[] };
    assert.equal(src.projects.find((p) => p.name === "lone")!.stars, null);
    assert.match((await app.get("/src")).body, /^lone +A gem without a repository\. +5\.0k↓$/m);
  });

  test("projects that aren't gems come after the gems, most starred first", async () => {
    const files = nodeFiles(ROOT);
    const extra = (name: string, stars: number) => ({
      name,
      url: `https://example.com/${name}`,
      description: name,
      gem: null,
      repo: null,
      downloads: null,
      stars,
    });
    const app = await serve({
      offline: true,
      files: {
        ...files,
        data: async (name) => {
          const data = (await files.data(name)) as { projects: unknown[] };
          return name === "projects" ? { ...data, projects: [...data.projects, extra("few", 1), extra("many", 99_999)] } : data;
        },
      },
    });
    const names = (JSON.parse((await app.get("/src", { accept: JSON_ })).body) as { projects: { name: string }[] }).projects.map((p) => p.name);
    assert.deepEqual(names.slice(-3), ["many", "rubygems.org", "few"]);
    await app.close();
  });

  test("a failing request answers 500 and the server keeps running", async (t) => {
    const errors = stub(t, console, "error", () => {});
    const app = await serve({ offline: true, files: nodeFiles(fs.mkdtempSync(path.join(os.tmpdir(), "sferik-"))) }); // no data/
    const res = await app.get("/whoami", { accept: JSON_ });
    assert.deepEqual(
      [res.status, res.type, JSON.parse(res.body)],
      [500, "application/json; charset=utf-8", { error: "Internal Server Error", code: "internal" }],
    );
    const text = await app.get("/whoami");
    assert.deepEqual([text.status, text.type, text.body], [500, "text/plain; charset=utf-8", "Internal Server Error\n"]);
    // With the headers everything else has, to any origin.
    assert.match(res.headers.get("content-security-policy")!, /^default-src 'self'/);
    assert.deepEqual([res.headers.get("x-content-type-options"), res.headers.get("access-control-allow-origin")], ["nosniff", "*"]);
    assert.equal(errors.calls, 2);
    assert.equal((await app.get("/whoami", { accept: JSON_ })).status, 500);
    await app.close();
  });

  test("no recent push means no lastPush", async () => {
    const net = fakeNet({ "https://api.github.com/users/sferik/events/public?per_page=100": [{ type: "WatchEvent", repo: { name: "a/b" } }] });
    const app = await serve({ fetch: net.fetch });
    assert.equal(JSON.parse((await app.get("/contributions", { accept: JSON_ })).body).lastPush, null);
    await app.close();
  });

  test("the last push is the latest of the events, wherever in the list GitHub puts it", async () => {
    const push = (head: string, created_at: string) => ({ type: "PushEvent", repo: { name: "sferik/x-ruby" }, payload: { head }, created_at });
    const events = [
      push("second", "2026-10-08T00:27:41Z"),
      { type: "WatchEvent", repo: { name: "a/b" }, created_at: "2026-10-09T00:00:00Z" },
      push("first", "2026-10-07T18:06:59Z"),
      push("latest", "2026-10-08T03:52:49Z"),
      { type: "PushEvent", repo: { name: "a/b" }, payload: {}, created_at: "2026-10-09T00:00:00Z" }, // a push of nothing
      push("third", "2026-10-08T00:59:45Z"),
    ];
    const net = fakeNet({ "https://api.github.com/users/sferik/events/public?per_page=100": events });
    const app = await serve({ fetch: net.fetch });
    const graph = JSON.parse((await app.get("/contributions", { accept: JSON_ })).body);
    assert.deepEqual(graph.lastPush, { repo: "sferik/x-ruby", sha: "latest", at: "2026-10-08T03:52:49Z" });
    await app.close();
  });

  test("keeps the last push when the latest events have none", async () => {
    let clock = 0;
    let events: object[] = [{ type: "PushEvent", repo: { name: "sferik/x-ruby" }, payload: { head: "abc1234def5678" }, created_at: "2026-10-01T12:00:00Z" }];
    const net = fakeNet({ "https://api.github.com/users/sferik/events/public?per_page=100": () => Promise.resolve(Response.json(events)) });
    const app = await serve({ fetch: net.fetch, now: () => clock });
    const push = async () => JSON.parse((await app.get("/contributions", { accept: JSON_ })).body).lastPush;
    assert.equal((await push()).sha, "abc1234def5678");
    events = [{ type: "WatchEvent", repo: { name: "a/b" } }];
    clock += 3600e3;
    await push(); // stale, while it refreshes in the background
    await new Promise((r) => setTimeout(r, 20));
    assert.equal((await push()).sha, "abc1234def5678");
    await app.close();
  });

  test("caches, serves stale while refreshing, and keeps old values when a refresh fails", async () => {
    let clock = 0;
    let gems: { name: string; downloads: number }[] | Error = [{ name: "multi_json", downloads: 1 }];
    const net = fakeNet({ "https://rubygems.org/api/v1/owners/sferik/gems.json": () => (gems instanceof Error ? Promise.reject(gems) : Response.json(gems)) });
    const app = await serve({ fetch: net.fetch, now: () => clock });
    const total = async () => JSON.parse((await app.get("/src", { accept: JSON_ })).body).total.downloads;
    const asOf = async () => JSON.parse((await app.get("/src", { accept: JSON_ })).body).asOf;
    const rubygemsCalls = () => net.calls.filter((c) => c.url.startsWith("https://rubygems.org/")).length;

    assert.equal(await total(), 1);
    assert.equal(await total(), 1);
    assert.equal(rubygemsCalls(), 1); // cached
    assert.equal(await asOf(), "1970-01-01T00:00:00Z");

    gems = [{ name: "multi_json", downloads: 2 }];
    clock += 3600e3;
    assert.equal(await total(), 1); // stale, while it refreshes in the background
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(await total(), 2);
    assert.equal(rubygemsCalls(), 2);
    assert.equal(await asOf(), "1970-01-01T01:00:00Z");

    gems = new Error("down");
    clock += 3600e3;
    await total();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(await total(), 2); // the failed refresh kept the old value
    assert.equal(await asOf(), "1970-01-01T01:00:00Z"); // which is as old as it was
    // And still live, an hour old; two hours old, it's what was last known.
    const live = async () => JSON.parse((await app.get("/src", { accept: JSON_ })).body).live;
    assert.equal(await live(), true);
    clock += 3600e3 - 1;
    assert.equal(await live(), true);
    clock += 1;
    assert.equal(await live(), false);
    await app.close();
  });
});

// ------------------------------------------------------------ OpenAPI

// Just enough JSON Schema to check the API's responses against its spec:
// returns a list of mismatches, empty when the value fits.
type Schema = { [key: string]: unknown };
function validate(spec: Schema, schema: Schema, value: unknown, at = "$"): string[] {
  if (typeof schema.$ref === "string") {
    const target = schema.$ref
      .slice(2)
      .split("/")
      .reduce((node: Schema, key) => node[key] as Schema, spec);
    return validate(spec, target, value, at);
  }
  if (schema.oneOf) {
    const fits = (schema.oneOf as Schema[]).filter((s) => !validate(spec, s, value, at).length).length;
    return fits === 1 ? [] : [`${at}: matches ${fits} of oneOf`];
  }
  const kind = value === null ? "null" : Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : typeof value;
  const types = [schema.type ?? []].flat() as string[];
  if (types.length && !types.includes(kind) && !(kind === "integer" && types.includes("number"))) return [`${at}: ${kind}, not ${types.join(" or ")}`];
  if ("const" in schema && value !== schema.const) return [`${at}: not ${JSON.stringify(schema.const)}`];
  if (schema.enum && !(schema.enum as unknown[]).includes(value)) return [`${at}: ${JSON.stringify(value)} isn't one of the enum`];
  if (typeof value === "string" && schema.pattern && !new RegExp(schema.pattern as string).test(value)) return [`${at}: doesn't match ${schema.pattern}`];
  if (typeof value === "number" && ((schema.minimum as number) > value || (schema.maximum as number) < value)) return [`${at}: out of range`];
  if (Array.isArray(value)) return value.flatMap((v, i) => validate(spec, schema.items as Schema, v, `${at}[${i}]`));
  if (kind !== "object") return [];
  const props = (schema.properties ?? {}) as Record<string, Schema>;
  const obj = value as Record<string, unknown>;
  return [
    ...((schema.required ?? []) as string[]).filter((k) => !(k in obj)).map((k) => `${at}.${k}: missing`),
    ...Object.keys(obj).flatMap((k) =>
      k in props
        ? validate(spec, props[k], obj[k], `${at}.${k}`)
        : schema.additionalProperties === false
          ? [`${at}.${k}: not in the spec`]
          : typeof schema.additionalProperties === "object"
            ? validate(spec, schema.additionalProperties as Schema, obj[k], `${at}.${k}`)
            : [],
    ),
  ];
}

describe("the OpenAPI spec", () => {
  const spec = JSON.parse(fs.readFileSync(path.join(ROOT, "public", "openapi.json"), "utf8")) as Schema;
  type Parameter = { name: string; in: string; example: string };
  type Header = { required?: boolean; schema: Schema };
  type Operation = {
    parameters?: (Parameter | { $ref: string })[];
    responses: { "200": { headers: Record<string, Header | { $ref: string }>; content: Record<string, { schema: Schema }> }; "304"?: { $ref: string } };
  };
  const paths = spec.paths as Record<string, { get?: Operation }>;
  // What a reference points to in the spec, or what's there, if it isn't one.
  const resolved = <T extends object>(node: T | { $ref: string }): T =>
    "$ref" in node
      ? (node.$ref
          .slice(2)
          .split("/")
          .reduce((at, key) => (at as Record<string, unknown>)[key], spec as unknown) as T)
      : node;
  const parametersOf = (operation: Operation) => (operation.parameters ?? []).map((p) => resolved<Parameter>(p));

  test("is served at /openapi.json, to any origin", async () => {
    const app = await serve({ offline: true });
    const res = await app.get("/openapi.json");
    assert.equal(res.status, 200);
    assert.match(res.type, /^application\/openapi\+json/);
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
    assert.deepEqual(JSON.parse(res.body), spec);
    assert.equal((spec as { openapi: string }).openapi, "3.1.0");
    await app.close();
  });

  test("lists every resource the home page and its pages are built from", async () => {
    const app = await serve({ offline: true });
    const home = JSON.parse((await app.get("/", { accept: JSON_ })).body) as { modules: { url: string }[]; pages: Record<string, string> };
    for (const url of ["/", "/resume", ...home.modules.map((m) => m.url), ...Object.values(home.pages)]) assert.ok(paths[url], `${url} is in the spec`);
    await app.close();
  });

  // Offline (the snapshots) and live (with a push, so lastPush isn't null).
  for (const [label, options] of [
    ["offline", { offline: true }],
    ["live", { fetch: fakeNet().fetch }],
  ] as const) {
    test(`every path answers in every format it lists, and the JSON fits its schema (${label})`, async (t) => {
      const app = await serve(options);
      t.after(() => app.close());
      for (const [url, item] of Object.entries(paths)) {
        if (!item.get) continue; // /write only takes POST; the tests below cover it
        // With the example of each parameter it takes: WebFinger's account.
        const query = new URLSearchParams(
          parametersOf(item.get)
            .filter((p) => p.in === "query")
            .map((p) => [p.name, p.example]),
        ).toString();
        for (const [type, { schema }] of Object.entries(item.get.responses["200"].content)) {
          const res = await app.get(query ? `${url}?${query}` : url, { accept: type });
          assert.equal(res.status, 200, `${url} as ${type}`);
          assert.equal(res.type.split(";")[0], type, `${url} as ${type}`);
          if (type === JSON_) assert.deepEqual(validate(spec, schema, JSON.parse(res.body)), [], `${url} as JSON`);
        }
      }
    });
  }

  // What a client that keeps what it's told goes by: which version a response is, how long it's good for, and
  // that asking after the version it has is answered without the body.
  test("every GET says which version it is and how long it's good for, as the spec says, and is a 304 when asked after by its ETag", async (t) => {
    const app = await serve({ offline: true });
    t.after(() => app.close());
    const unchanged = resolved<{ headers: Record<string, Header | { $ref: string }> }>({ $ref: "#/components/responses/NotModified" });
    for (const [url, item] of Object.entries(paths)) {
      if (!item.get) continue;
      const parameters = parametersOf(item.get);
      assert.deepEqual(
        parameters.filter((p) => p.in === "header").map((p) => p.name),
        ["If-None-Match", "Cache-Control"],
        `${url} takes them`,
      );
      assert.equal(item.get.responses["304"]?.$ref, "#/components/responses/NotModified", `${url} may not have changed`);
      const query = new URLSearchParams(parameters.filter((p) => p.in === "query").map((p) => [p.name, p.example])).toString();
      const { headers, content } = item.get.responses["200"];
      const cacheControl = resolved<Header>(headers["Cache-Control"]).schema as { const?: string; enum?: string[] };
      for (const type of Object.keys(content)) {
        const ask = (more: Record<string, string> = {}) => app.get(query ? `${url}?${query}` : url, { accept: type, headers: more });
        const res = await ask();
        // Each header the spec says is always there is, and is what it says.
        for (const [name, header] of Object.entries(headers)) {
          const { required, schema } = resolved<Header>(header);
          const value = res.headers.get(name);
          if (required) assert.ok(value, `${url} as ${type} has ${name}`);
          if (value !== null) assert.deepEqual(validate(spec, schema, schema.type === "integer" ? Number(value) : value), [], `${url} as ${type}: ${name}`);
        }
        assert.match(res.headers.get("etag")!, /^"[0-9a-f]+-[0-9a-f]+"$/);
        // A page is to be asked after each time, and the rest is good for as long as the spec says.
        const good = type === "text/html" ? "no-cache" : (cacheControl.const ?? cacheControl.enum![0]);
        assert.equal(res.headers.get("cache-control"), good, `${url} as ${type}`);
        // Asked after by its ETag (which a proxy may have weakened), it hasn't changed.
        for (const tag of [res.headers.get("etag")!, `W/${res.headers.get("etag")!}`]) {
          const again = await ask({ "if-none-match": tag });
          assert.deepEqual([again.status, again.body], [304, ""], `${url} as ${type}, asked after`);
          for (const [name, header] of Object.entries(unchanged.headers))
            if (resolved<Header>(header).required) assert.equal(again.headers.get(name), res.headers.get(name), `${url} as ${type}: a 304's ${name}`);
        }
        assert.equal((await ask({ "if-none-match": '"another"' })).status, 200);
      }
    }
  });

  test("describes what isn't a resource, too: the feed, the version, the status, the motto, and WebFinger", () => {
    for (const url of ["/talks.atom", "/version", "/status", "/.signature", "/.well-known/webfinger"]) assert.ok(paths[url]?.get, `${url} is in the spec`);
  });

  test("the validator catches what doesn't fit", () => {
    const s = (schema: Schema, value: unknown) => validate(spec, schema, value);
    assert.deepEqual(s({ type: "string" }, 1), ["$: integer, not string"]);
    assert.deepEqual(s({ type: "number" }, 1), []);
    assert.deepEqual(s({ const: "p" }, "q"), ['$: not "p"']);
    assert.deepEqual(s({ enum: ["a"] }, "b"), ['$: "b" isn\'t one of the enum']);
    assert.deepEqual(s({ type: "string", pattern: "^a$" }, "b"), ["$: doesn't match ^a$"]);
    assert.deepEqual(s({ type: "integer", minimum: 0, maximum: 4 }, 5), ["$: out of range"]);
    assert.deepEqual(s({ oneOf: [{ type: "string" }, { type: "string" }] }, "x"), ["$: matches 2 of oneOf"]);
    assert.deepEqual(s({ type: "object", required: ["a"], properties: {}, additionalProperties: false }, { b: 1 }), ["$.a: missing", "$.b: not in the spec"]);
    assert.deepEqual(s({ type: "object" }, { b: 1 }), []);
    assert.deepEqual(s({ type: "object", additionalProperties: { type: "string" } }, { b: 1 }), ["$.b: integer, not string"]);
    assert.deepEqual(s({ $ref: "#/components/schemas/Day" }, { date: "2026-10-02", count: 1, level: 9 }), ["$.level: out of range"]);
  });
});

// ------------------------------------------------------------ the graph

describe("the contribution graph's shades", () => {
  test("go by quartile of the days with any, and none is 0", () => {
    const days = [0, 1, 2, 3, 4, 5, 6, 7, 8].map((count, i) => ({ date: `2026-10-0${i + 1}`, count, level: 1 }));
    assert.deepEqual(
      shade(days).map((d) => d.level),
      [0, 1, 1, 2, 2, 3, 3, 4, 4],
    );
    assert.deepEqual(shade([{ date: "2026-10-01", count: 0, level: 2 }]), [{ date: "2026-10-01", count: 0, level: 0 }]);
  });
});

// ------------------------------------------------------- who and write

const TOKEN = "0123456789abcdef";

describe("who's logged in", () => {
  test("a tab checks in with its token and page, and gets a terminal", async () => {
    let time = Date.parse("2026-10-06T20:00:00Z");
    const app = await serve({ offline: true, now: () => time });
    const first = await app.get(`/who?token=${TOKEN}&page=/talks`, { method: "POST" });
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("cache-control"), "no-store");
    assert.deepEqual(JSON.parse(first.body), { you: "ttys000", users: [{ tty: "ttys000", page: "/talks", login: "2026-10-06T20:00:00.000Z", idle: 0 }] });
    time += 90e3;
    const second = JSON.parse((await app.get(`/who?token=${"f".repeat(16)}&page=/`, { method: "POST" })).body);
    assert.equal(second.you, "ttys001");
    assert.deepEqual(
      second.users.map((u: { tty: string; idle: number }) => [u.tty, u.idle]),
      [
        ["ttys000", 90],
        ["ttys001", 0],
      ],
    );
    // The same token keeps its terminal and login, on another page.
    const again = JSON.parse((await app.get(`/who?token=${TOKEN}&page=/resume`, { method: "POST" })).body);
    assert.deepEqual([again.you, again.users[0].page, again.users[0].login], ["ttys000", "/resume", "2026-10-06T20:00:00.000Z"]);
    // Anyone can ask who's on, as JSON or as who's output; nobody's tokens are in it.
    const json = await app.get("/who", { accept: JSON_ });
    assert.equal(json.headers.get("cache-control"), "public, max-age=5"); // a few seconds, so a cache can answer for the host
    assert.deepEqual(
      JSON.parse(json.body).users.map((u: { tty: string }) => u.tty),
      ["ttys000", "ttys001"],
    );
    assert.doesNotMatch(json.body, new RegExp(TOKEN));
    assert.equal((await app.get("/who")).body, "sferik   ttys000  Oct  6 20:00\nsferik   ttys001  Oct  6 20:01\n");
    // Three minutes without checking in logs a terminal out, and frees its number.
    time += 181e3;
    assert.equal((await app.get("/who")).body, ""); // like who, which prints nothing with nobody on
    assert.equal(JSON.parse((await app.get(`/who?token=${"e".repeat(16)}&page=/`, { method: "POST" })).body).you, "ttys000");
    await app.close();
  });

  test("the host reads the terminals from its storage once, and keeps them there for the next host", async () => {
    const storage = memoryStorage();
    let lists = 0;
    let down = true;
    const counted = {
      ...storage,
      list: <T>(options: { prefix: string }) => (lists++, down ? Promise.reject<Map<string, T>>(new Error("storage is down")) : storage.list<T>(options)),
    };
    const host = createHost(counted, () => 0);
    // A read that fails is tried again.
    await assert.rejects(host.who(), /storage is down/);
    down = false;
    assert.equal((await host.beat(TOKEN, "/")).you, "ttys000");
    assert.equal((await host.beat("f".repeat(16), "/talks")).you, "ttys001");
    assert.equal((await host.who()).length, 2);
    assert.equal(lists, 2);
    // What it kept in memory is in storage too: a host that starts over (a Durable Object that was idle) has it.
    assert.deepEqual(
      (await createHost(storage, () => 0).who()).map((u) => [u.tty, u.page]),
      [
        ["ttys000", "/"],
        ["ttys001", "/talks"],
      ],
    );
  });

  test("turns away a check-in without a good token or page", async () => {
    const app = await serve({ offline: true });
    for (const query of ["", `?token=${TOKEN}`, `?token=short&page=/`, `?token=${TOKEN}&page=/elsewhere`]) {
      const res = await app.get(`/who${query}`, { method: "POST" });
      assert.equal(res.status, 400, query);
      assert.equal(res.body, "Bad Request: token and page are required\n");
    }
    // As JSON, for a client that prefers it, with a code for which it was.
    for (const [query, code] of [
      ["?token=short&page=/", "bad_token"],
      [`?token=${TOKEN}&page=/elsewhere`, "bad_page"],
    ]) {
      const res = await app.get(`/who${query}`, { method: "POST", accept: JSON_ });
      assert.deepEqual([res.status, res.type, JSON.parse(res.body)], [400, "application/json; charset=utf-8", { error: "token and page are required", code }]);
    }
    await app.close();
  });

  test("the POSTs turn away another site's page, but not this site's, or curl", async () => {
    const app = await serve({ offline: true, mail: async () => {} });
    const post = (url: string, headers: Record<string, string>) => app.get(url, { method: "POST", body: "hello", headers });
    for (const url of [`/who?token=${TOKEN}&page=/`, "/write"]) {
      // Browsers say where a request is from; one that's too old for Sec-Fetch-Site still sends a POST's Origin.
      for (const headers of [
        { "sec-fetch-site": "cross-site" },
        { "sec-fetch-site": "same-site" },
        { origin: "https://evil.example" },
        { origin: "null" },
      ] as Record<string, string>[]) {
        const res = await post(url, { ...headers, accept: JSON_ });
        assert.deepEqual(
          [res.status, JSON.parse(res.body)],
          [403, { error: "that's for this site's own pages", code: "cross_origin" }],
          JSON.stringify(headers),
        );
      }
      assert.equal((await post(url, { "sec-fetch-site": "cross-site" })).body, "Forbidden: that's for this site's own pages\n");
    }
    const ok = async (headers: Record<string, string>) => (await post(`/who?token=${TOKEN}&page=/`, headers)).status;
    assert.equal(await ok({}), 200); // curl
    assert.equal(await ok({ "sec-fetch-site": "same-origin" }), 200);
    assert.equal(await ok({ "sec-fetch-site": "none" }), 200);
    assert.equal(await ok({ "sec-fetch-site": "same-origin", origin: "https://evil.example" }), 200); // the browser's word wins
    assert.equal(await ok({ origin: app.origin }), 200); // an old browser, on this site
    await app.close();
  });

  test("with a ration, turns away an address that checks in too often", async () => {
    let allowed = true;
    const app = await serve({ offline: true, limit: async () => allowed });
    assert.equal((await app.get(`/who?token=${TOKEN}&page=/`, { method: "POST" })).status, 200);
    allowed = false;
    const res = await app.get(`/who?token=${TOKEN}&page=/`, { method: "POST", accept: JSON_ });
    assert.deepEqual([res.status, res.headers.get("retry-after")], [429, "60"]);
    assert.deepEqual(JSON.parse(res.body), { error: "a check-in a minute is plenty", code: "busy" });
    assert.equal((await app.get("/who")).status, 200); // looking is free
    await app.close();
  });

  test("an IPv6 address is rationed as its network, the first 64 bits, and an IPv4 one as itself", () => {
    assert.equal(whose("192.0.2.1"), "192.0.2.1");
    assert.equal(whose("2001:db8:1:2:3:4:5:6"), "2001:db8:1:2::/64");
    assert.equal(whose("2001:db8:1:2:ffff:ffff:ffff:ffff"), whose("2001:db8:1:2::1"));
    assert.notEqual(whose("2001:db8:1:3::1"), whose("2001:db8:1:2::1"));
    // However it's written: in capitals, with zeros in front, or with "::" for the zeros, wherever they are.
    assert.equal(whose("2001:0DB8:0001:0002::1"), "2001:db8:1:2::/64");
    assert.equal(whose("2001:db8::1"), "2001:db8:0:0::/64");
    assert.equal(whose("2001:db8::1:2:3:4:5"), "2001:db8:0:1::/64");
    assert.equal(whose("2001:db8:1:2::"), "2001:db8:1:2::/64");
    assert.equal(whose("::1"), "0:0:0:0::/64");
    assert.equal(whose("fe80::1%en0"), "fe80:0:0:0::/64");
    // An IPv4 address written as an IPv6 one is the IPv4 address, not one of a network they'd all share.
    assert.equal(whose("::ffff:192.0.2.1"), "192.0.2.1");
    // And what's no address at all (a socket that has gone) is whatever it is, not an error.
    assert.equal(whose("undefined"), "undefined");
    assert.equal(whose("1:2:3:4:5:6:7:8:9"), "1:2:3:4::/64");
  });

  test("the host forgets what has been kept long enough in one request to its storage, or one for each 128 keys", async () => {
    const storage = memoryStorage();
    const deleted: (string | string[])[] = [];
    const counted = { ...storage, delete: (keys: string | string[]) => (deleted.push(keys), storage.delete(keys)) };
    let time = 0;
    const host = createHost(counted, () => time);
    for (let i = 0; i < 130; i++) await host.beat(`token-${String(i).padStart(10, "0")}`, "/");
    // While they're all logged in, there's nothing to forget, and storage isn't asked to.
    assert.equal((await host.who()).length, 130);
    assert.equal(deleted.length, 0);
    // Three minutes on, one has checked in again, and the rest are gone: 129 of them, in two requests.
    time += 2 * 60e3;
    await host.beat("token-0000000007", "/talks");
    time += 60e3 + 1;
    assert.deepEqual(
      (await host.who()).map((u) => [u.tty, u.page]),
      [["ttys007", "/talks"]],
    );
    assert.deepEqual(
      deleted.map((keys) => keys.length),
      [128, 1],
    );
    assert.equal((await storage.list({ prefix: "tty:" })).size, 1);
    // So are a day's keys, a day on: the keys of messages that were sent.
    for (let i = 0; i < 3; i++) await host.delivered(`key-${String(i).padStart(12, "0")}`);
    deleted.length = 0;
    time += 864e5;
    await host.mail("192.0.2.1");
    assert.deepEqual(
      deleted.filter(Array.isArray).map((keys) => keys.map((key) => key.split(":")[0])),
      [["key", "key", "key"]],
    );
    assert.equal((await storage.list({ prefix: "key:" })).size, 0);
  });

  test("has room for a thousand terminals; after that, a tab can only look", async () => {
    const host = createHost(memoryStorage(), () => 0);
    for (let i = 0; i < 1000; i++) await host.beat(`token-${String(i).padStart(10, "0")}`, "/");
    const full = await host.beat("one-too-many-0000", "/");
    assert.deepEqual([full.you, full.users.length, full.users.at(-1)!.tty], [null, 1000, "ttys999"]);
  });
});

describe("write", () => {
  const letters: Letter[] = [];
  const mail = async (l: Letter) => void letters.push(l);
  const post = (app: App, body: string, query = "", headers: Record<string, string> = {}) => app.get(`/write${query}`, { method: "POST", body, headers });
  const asJSON = { accept: JSON_ };
  const said = (res: { status: number; body: string }) => [res.status, JSON.parse(res.body)];

  test("emails the message, with a Reply-To from the address in it, and the terminal it's from", async () => {
    const app = await serve({ offline: true, mail });
    const res = await post(app, "Hi! Write back to someone@example.com.\n", "?tty=ttys004");
    assert.deepEqual([res.status, res.body], [202, "write: message sent to sferik\n"]);
    assert.deepEqual(letters.at(-1), { text: "Hi! Write back to someone@example.com.\n", tty: "ttys004", replyTo: "someone@example.com" });
    await app.close();
  });

  test("answers in JSON for a client that prefers it, with a code for each way it can go wrong", async (t) => {
    stub(t, console, "error", () => {});
    let time = Date.parse("2026-10-06T20:00:00Z");
    const app = await serve({ offline: true, mail, now: () => time });
    assert.deepEqual(said(await post(app, " ", "", asJSON)), [400, { error: "nothing to send", code: "empty" }]);
    assert.deepEqual(said(await post(app, "x".repeat(5001), "", asJSON)), [413, { error: "that's too long for write; try mail", code: "too_long" }]);
    assert.deepEqual(said(await post(app, "hello", "", { ...asJSON, "idempotency-key": "short" })), [
      400,
      { error: "that's no Idempotency-Key; try 16 to 64 letters, digits, hyphens, and underscores", code: "bad_key" },
    ]);
    const sent = await post(app, "hello", "", asJSON);
    assert.deepEqual([...said(sent), sent.type], [202, { message: "message sent to sferik" }, "application/json; charset=utf-8"]);
    assert.deepEqual(said(await post(app, "again", "", asJSON)), [429, { error: "one message a minute, please", code: "busy" }]);
    for (let i = 0; i < 19; i++) {
      time += 60e3;
      await post(app, `message ${i}`);
    }
    time += 60e3;
    assert.deepEqual(said(await post(app, "too many", "", asJSON)), [
      429,
      { error: "sferik has had enough messages for today; try again tomorrow", code: "full" },
    ]);
    await app.close();

    const nowhere = await serve({ offline: true });
    assert.deepEqual(said(await post(nowhere, "hello", "", asJSON)), [503, { error: "sferik isn't taking messages here", code: "unavailable" }]);
    await nowhere.close();
    const broken = await serve({ offline: true, mail: () => Promise.reject(new Error("no route")) });
    const lost = await post(broken, "hello", "", asJSON);
    assert.deepEqual(said(lost), [502, { error: "the message didn't go through; try again later", code: "undelivered" }]);
    await broken.close();
  });

  test("with a key, a message sent again isn't emailed twice: for a day", async () => {
    let time = Date.parse("2026-10-06T20:00:00Z");
    const app = await serve({ offline: true, mail, now: () => time });
    const key = { "idempotency-key": "0f8fad5b-d9cb-469f-a165-70867728950e" };
    const before = letters.length;
    assert.equal((await post(app, "once", "", key)).status, 202);
    const again = await post(app, "once", "", key); // within the minute, when another message would be turned away
    assert.deepEqual([again.status, again.body, letters.length - before], [202, "write: message sent to sferik\n", 1]);
    assert.equal((await post(app, "another", "", { "idempotency-key": "another-key-0000" })).status, 429);
    time += 864e5 - 1;
    assert.deepEqual([(await post(app, "once", "", key)).status, letters.length - before], [202, 1]);
    time += 1; // a day on, the key is forgotten, and the message is a new one
    assert.deepEqual([(await post(app, "once", "", key)).status, letters.length - before], [202, 2]);
    await app.close();
  });

  test("a message that didn't go through isn't one of the day's twenty", async (t) => {
    stub(t, console, "error", () => {});
    let time = Date.parse("2026-10-06T20:00:00Z");
    let down = true;
    const app = await serve({
      offline: true,
      now: () => time,
      mail: async () => {
        if (down) throw new Error("no route");
      },
    });
    // More than a day's worth, none of them delivered.
    for (let i = 0; i < 25; i++) {
      assert.equal((await post(app, `message ${i}`)).status, 502);
      time += 60e3;
    }
    down = false;
    assert.equal((await post(app, "at last")).status, 202);
    await app.close();
    // Nothing sent today, nothing to give back.
    const storage = memoryStorage();
    await createHost(storage, () => time).unsent();
    assert.equal((await storage.list({ prefix: "mail:" })).size, 0);
  });

  test("forgets the key of a message that didn't go through, so sending it again sends it", async (t) => {
    stub(t, console, "error", () => {});
    let time = Date.parse("2026-10-06T20:00:00Z");
    let down = true;
    const sent: Letter[] = [];
    const flaky = async (l: Letter) => {
      if (down) throw new Error("no route");
      sent.push(l);
    };
    const app = await serve({ offline: true, mail: flaky, now: () => time });
    const key = { "idempotency-key": "0f8fad5b-d9cb-469f-a165-70867728950e" };
    const lost = await post(app, "hello", "", key);
    assert.deepEqual([lost.status, lost.headers.get("retry-after")], [502, "60"]);
    down = false;
    // Sent again before that, as by one who never heard that it failed, it's told so, and how much longer to wait.
    time += 20e3;
    const early = await post(app, "hello", "", { ...key, ...asJSON });
    assert.deepEqual(
      [...said(early), early.headers.get("retry-after")],
      [502, { error: "the message didn't go through; try again later", code: "undelivered" }, "40"],
    );
    assert.equal((await post(app, "hello", "", { "idempotency-key": "another-key-0000" })).status, 429); // another message is one too many
    time += 40e3 - 1;
    assert.deepEqual([(await post(app, "hello", "", key)).headers.get("retry-after"), sent.length], ["1", 0]);
    time += 1; // when it said to
    assert.deepEqual([(await post(app, "hello", "", key)).status, sent.length], [202, 1]);
    await app.close();
  });

  test("with a key, a message asked after while it's still being sent is told to ask again, not that it was sent", async (t) => {
    stub(t, console, "error", () => {});
    let time = Date.parse("2026-10-06T20:00:00Z");
    const sent: Letter[] = [];
    // An email that takes as long as the test lets it, then goes through or doesn't.
    let settle: { resolve: () => void; reject: (err: Error) => void } | undefined;
    const slow = (l: Letter) => new Promise<void>((resolve, reject) => (settle = { resolve: () => (sent.push(l), resolve()), reject }));
    // The email on its way, once there is one.
    const email = async () => {
      while (!settle) await new Promise((r) => setTimeout(r, 5));
      const { resolve, reject } = settle;
      settle = undefined;
      return { resolve, reject };
    };
    const app = await serve({ offline: true, mail: slow, now: () => time });
    const key = { "idempotency-key": "0f8fad5b-d9cb-469f-a165-70867728950e", accept: JSON_ };
    const sending = async () => {
      const res = await post(app, "hello", "", key);
      return [res.status, JSON.parse(res.body), res.headers.get("retry-after")];
    };
    const still = [409, { error: "that message is still being sent; ask again in a moment", code: "sending" }, "5"];

    // It doesn't go through: the one who asked meanwhile wasn't told it had.
    const lost = post(app, "hello", "", key);
    const failing = await email();
    assert.deepEqual(await sending(), still);
    failing.reject(new Error("no route"));
    assert.equal((await lost).status, 502);
    assert.equal(sent.length, 0);

    // It does: until then it's still being sent, and after that it's sent, once.
    time += 60e3;
    const first = post(app, "hello", "", key);
    const going = await email();
    assert.deepEqual(await sending(), still);
    going.resolve();
    assert.equal((await first).status, 202);
    assert.deepEqual([(await sending()).slice(0, 2), sent.length], [[202, { message: "message sent to sferik" }], 1]);
    await app.close();

    // One never heard of again (the email neither went nor failed) is free to be sent anew, a minute on.
    const host = createHost(memoryStorage(), () => time);
    assert.equal(await host.mail("192.0.2.1", "lost-key-00000000"), "ok");
    assert.deepEqual(await host.mail("192.0.2.2", "lost-key-00000000"), { why: "sending", wait: 5 });
    time += 60e3;
    assert.equal(await host.mail("192.0.2.2", "lost-key-00000000"), "ok");
  });

  test("rations messages: one a minute from an address, and twenty a day", async () => {
    let time = Date.parse("2026-10-06T20:00:00Z");
    const app = await serve({ offline: true, mail, now: () => time });
    assert.equal((await post(app, "one", "?tty=nonsense")).status, 202);
    assert.equal(letters.at(-1)!.tty, null); // not a terminal's name
    const busy = await post(app, "two");
    assert.deepEqual([busy.status, busy.body, busy.headers.get("retry-after")], [429, "write: one message a minute, please\n", "60"]);
    for (let i = 0; i < 19; i++) {
      time += 60e3;
      assert.equal((await post(app, `message ${i}`)).status, 202);
    }
    time += 60e3;
    const full = await post(app, "too many");
    assert.deepEqual(
      [full.status, full.body, full.headers.get("retry-after")],
      [429, "write: sferik has had enough messages for today; try again tomorrow\n", "13200"], // 20:20 UTC, so 3 hours 40 minutes
    );
    time += 864e5; // the next day
    assert.equal((await post(app, "tomorrow")).status, 202);
    await app.close();
  });

  test("turns away nothing, too much, and everything when there's no way to send it", async () => {
    const app = await serve({ offline: true, mail });
    assert.deepEqual([(await post(app, "  \n")).status, (await post(app, "\n")).body], [400, "write: nothing to send\n"]);
    const long = await post(app, "x".repeat(5001));
    assert.deepEqual([long.status, long.body], [413, "write: that's too long for write; try mail\n"]);
    await app.close();
    const nowhere = await serve({ offline: true });
    const res = await post(nowhere, "hello");
    assert.deepEqual([res.status, res.body], [503, "write: sferik isn't taking messages here\n"]);
    await nowhere.close();
  });

  test("says so when the email doesn't go through", async (t) => {
    stub(t, console, "error", () => {});
    const app = await serve({
      offline: true,
      mail: async () => {
        throw new Error("no route");
      },
    });
    const res = await post(app, "hello");
    assert.deepEqual([res.status, res.body], [502, "write: the message didn't go through; try again later\n"]);
    await app.close();
  });

  test("the email: plain text in base64, signed, from sferik.net", () => {
    const date = new Date("2026-10-06T20:00:00Z");
    const raw = letter(
      { text: "Grüße, ".repeat(20), tty: "ttys002", replyTo: "a@b.co" },
      { from: "write@sferik.net", to: "sferik@gmail.com", date, id: "abc" },
    );
    const [head, body] = raw.split("\r\n\r\n");
    assert.equal(
      head,
      [
        "From: sferik.net <write@sferik.net>",
        "To: sferik@gmail.com",
        "Reply-To: a@b.co",
        "Subject: Message from ttys002",
        "Date: Tue, 06 Oct 2026 20:00:00 GMT",
        "Message-ID: <abc@sferik.net>",
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
        "Content-Transfer-Encoding: base64",
      ].join("\r\n"),
    );
    assert.ok(body.split("\r\n").every((line) => line.length <= 76));
    assert.equal(Buffer.from(body, "base64").toString(), `${"Grüße, ".repeat(20)}\n\n-- \nSent with write from ttys002 on sferik.net\n`);
    const anonymous = letter({ text: "hi", tty: null, replyTo: null }, { from: "f@x.y", to: "t@x.y", date, id: "x" });
    assert.match(anonymous, /\r\nSubject: Message from sferik\.net\r\n/);
    assert.doesNotMatch(anonymous, /Reply-To/);
    assert.match(Buffer.from(anonymous.split("\r\n\r\n")[1], "base64").toString(), /from a terminal on sferik\.net/);
  });
});

// ---------------------------------------------------------- the binary

test("node src/server.ts starts, serves, and shuts down on SIGTERM", async (t) => {
  const child = spawn("node", [path.join(ROOT, "src/server.ts")], { env: { ...process.env, PORT: "0", SFERIK_OFFLINE: "1" } });
  t.after(() => void child.kill("SIGKILL")); // if it's still running: an assertion failed
  const url = await new Promise<string>((resolve) => child.stdout.once("data", (d) => resolve(String(d).match(/http:\/\/\S+/)![0])));
  const res = await fetch(url + "/name", { headers: { accept: JSON_ } });
  assert.equal((await res.json()).commit, "8c0d698");
  // write's messages, printed rather than emailed.
  const printed = new Promise<string>((resolve) => child.stdout.once("data", (d) => resolve(String(d))));
  assert.equal((await fetch(url + "/write", { method: "POST", body: "hello" })).status, 202);
  assert.match(await printed, /write: \{ text: 'hello', tty: null, replyTo: null \}/);
  child.kill("SIGTERM");
  assert.equal(await new Promise((r) => child.on("exit", r)), 0);
});

// ------------------------------------------------------ LaTeX and PDF

const RESUME: Resume = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "resume.json"), "utf8"));

// Check a PDF's structure: header, trailer, and that every xref offset points at its object.
function checkPDF(pdf: Buffer) {
  const text = pdf.toString("latin1");
  assert.match(text, /^%PDF-1\.4\n/);
  assert.match(text, /%%EOF\n$/);
  const startxref = Number(text.match(/startxref\n(\d+)\n%%EOF\n$/)![1]);
  assert.equal(text.slice(startxref, startxref + 4), "xref");
  const [, count] = text.slice(startxref).match(/^xref\n0 (\d+)\n/)!;
  const offsets = [...text.slice(startxref).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
  assert.equal(offsets.length, Number(count) - 1);
  offsets.forEach((o, i) => assert.ok(text.startsWith(`${i + 1} 0 obj\n`, o), `object ${i + 1} at ${o}`));
  for (const m of text.matchAll(/<< \/Length (\d+) >>\nstream\n/g)) {
    const start = m.index + m[0].length;
    assert.equal(text.slice(start + Number(m[1]), start + Number(m[1]) + 10), "\nendstream");
  }
  return text;
}

describe("the resume as LaTeX and PDF", () => {
  let app: App;
  before(async () => {
    app = await serve({ offline: true, now: () => new Date(2027, 0, 15).getTime() });
  });
  after(() => app.close());

  test("negotiation offers them only where they exist", async () => {
    const all = ["html", "json", "text", "latex", "pdf"] as const;
    assert.equal(negotiate("application/pdf"), null);
    assert.equal(negotiate("application/pdf", [...all]), "pdf");
    assert.equal(negotiate("application/x-latex", [...all]), "latex");
    assert.equal(negotiate("application/x-tex", [...all]), "latex");
    assert.equal(negotiate("text/x-tex", [...all]), "latex");
    assert.equal(negotiate("application/*", [...all]), "json");

    const pdf = await app.get("/resume", { accept: "application/pdf" });
    assert.equal(pdf.status, 200);
    assert.equal(pdf.type, "application/pdf");
    assert.equal(pdf.headers.get("content-disposition"), 'inline; filename="erik-berlin-resume.pdf"');
    const latex = await app.get("/resume", { accept: "application/x-latex" });
    assert.match(latex.type, /^application\/x-latex/);
    assert.equal(latex.headers.get("content-disposition"), 'inline; filename="erik-berlin-resume.tex"');

    assert.equal((await app.get("/resume.pdf")).type, "application/pdf");
    assert.match((await app.get("/resume.tex")).body, /^% Erik Berlin's resume/);
    assert.equal((await app.get("/resume.pdf", { method: "HEAD" })).body, "");
    assert.equal((await app.get("/whoami", { accept: "application/pdf" })).status, 406);
    assert.equal((await app.get("/whoami.pdf")).status, 404);
    assert.match(
      (await app.get("/resume", { accept: "image/png" })).body,
      /Try text\/html, application\/json, text\/plain, application\/x-latex, or application\/pdf\./,
    );
  });

  test("the PDF is well formed: two Letter pages of Courier, bold headings, links", async () => {
    const text = checkPDF((await app.get("/resume.pdf")).bytes);
    assert.match(text, /\/Type \/Pages \/Kids \[[^\]]+\] \/Count 2 >>/);
    assert.match(text, /\/MediaBox \[0 0 612 792\]/);
    assert.match(text, /\/BaseFont \/Courier \/Encoding \/WinAnsiEncoding/);
    assert.match(text, /\/F2 9 Tf [^\n]* \(EXPERIENCE\) Tj/);
    assert.match(text, /\/F1 9 Tf [^\n]*Erik Berlin \x96 software engineer/); // the en dash, in WinAnsi
    assert.match(text, /\/URI \(mailto:sferik@gmail\.com\)/);
    assert.match(text, /\/URI \(https:\/\/github\.com\/sferik\)/);
    assert.match(text, /\/URI \(https:\/\/patents\.google\.com\/patent\/US20110153414A1\)/);
    assert.match(text, /\/Title \(Erik Berlin, r\xe9sum\xe9\)/);
    assert.match(text, /\(sferik\.net {20,}January 2027 {20,}2 of 2\) Tj/); // the current month
    assert.match((await app.get("/resume.txt")).body, /\nsferik\.net {20,}January 2027 {20,}SFERIK\(1\)\n$/);
  });

  test("the PDF escapes PDF syntax, falls back for unencodable characters, and keeps headings with their text", () => {
    const odd: Resume = structuredClone(RESUME);
    odd.basics.summary = "Parens (like these), a back\\slash, and an arrow → here. See https://example.com/x.";
    // Enough lines to force headings near page breaks.
    odd.projects = Array.from({ length: 80 }, (_, i) => ({ name: `project-${i}`, description: "x" }));
    const text = checkPDF(pdfResume(odd, new Date()));
    assert.match(text, /\( +Parens \\\(like these\\\), a back\\\\slash, and an arrow \? here\. See\) Tj/);
    assert.match(text, /\/URI \(https:\/\/example\.com\/x\)/); // a full URL, minus the period after it
    const pages = text.split("/Type /Page ").length - 1;
    assert.ok(pages >= 3, `${pages} pages`);
    // No page ends with a heading.
    for (const stream of text.matchAll(/stream\n([\s\S]*?)\nendstream/g)) {
      const body = stream[1].split("\n").slice(1, -1); // without the header and footer
      assert.ok(!/\/F2/.test(body.at(-1) ?? ""), "heading at the bottom of a page");
    }
  });

  test("the LaTeX escapes special characters and formats dates", async () => {
    assert.equal(
      tex("a & b % c $ d # e _ f { g } h ~ i ^ j \\ k – l — m “n” ‘o’"),
      "a \\& b \\% c \\$ d \\# e \\_ f \\{ g \\} h \\textasciitilde{} i \\textasciicircum{} j \\textbackslash{} k -- l --- m ``n'' `o'",
    );
    const doc = (await app.get("/resume.tex")).body;
    assert.match(doc, /^\\documentclass\[10pt,letterpaper\]\{article\}$/m);
    assert.match(doc, /\\begin\{document\}[\s\S]*\\end\{document\}\n$/);
    assert.match(doc, /\\textbf\{Founder, One Thing Incorporated\} \\hfill 2023--present/);
    assert.match(doc, /\\textbf\{Principal Software Engineer, Instacart\} \\hfill 2016\n/);
    assert.match(doc, /delayed\\_job/);
    assert.match(doc, /more than 5 billion combined downloads/);
    assert.match(doc, /\\emph\{Writing Fast Ruby\}/);
    assert.match(doc, /\\href\{mailto:sferik@gmail\.com\}\{sferik@gmail\.com\}/);
    assert.match(doc, /Raised \\\$5\.5 million/);
    assert.match(doc, /\\textbf\{Board of Directors\} \\hfill 2023--2026\\\\\n\\emph\{Pacific Primary\}\n\\par\{\\raggedright President 2025--2026/);
    assert.match(doc, /\\href\{https:\/\/pacificprimary\.org\}\{\\mbox\{pacificprimary\.org\}\}/);
    assert.match(doc, /\\href\{https:\/\/sferik\.net\/talks\}\{\\mbox\{sferik\.net\/talks\}\}/);
    assert.match(doc, /\\textbf\{Coach and mentor\} \\hfill 2013\\\\\n\\emph\{Rails Girls Summer of Code, Ruby Summer of Code, Google Summer of Code\}\n/);
    assert.match(
      doc,
      /\\heading\{Patents\}\n\\begin\{itemize\}\n {2}\\item \\href\{https:\/\/patents\.google\.com\/patent\/US20110153423A1\}\{Method and system for creating user based summaries for content distribution\}, US20110153423A1 \(2011\)\./,
    );
    assert.match(doc, /Known as Erik Michaels-Ober until June 24, 2017/);
    // Braces balance.
    const opens = (doc.replace(/\\[{}]/g, "").match(/\{/g) ?? []).length;
    const closes = (doc.replace(/\\[{}]/g, "").match(/\}/g) ?? []).length;
    assert.equal(opens, closes);
    assert.equal(latexResume(RESUME), doc);
  });
});

// A real TeX engine, when one is installed (brew install tectonic). CI skips this.
const tectonic = spawnSync("tectonic", ["--version"]).status === 0;
test("the LaTeX compiles with tectonic, warning-free, to two pages", { skip: !tectonic && "tectonic isn't installed" }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "resume-"));
  fs.writeFileSync(path.join(dir, "resume.tex"), latexResume(RESUME));
  const run = spawnSync("tectonic", ["--keep-logs", "resume.tex"], { cwd: dir, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const log = fs.readFileSync(path.join(dir, "resume.log"), "utf8");
  assert.doesNotMatch(log, /Overfull|Underfull|LaTeX Warning/);
  assert.match(log, /Output written on resume\.xdv \(2 pages/);
  assert.ok(fs.statSync(path.join(dir, "resume.pdf")).size > 10_000);
  fs.rmSync(dir, { recursive: true });
});
