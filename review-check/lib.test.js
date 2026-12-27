"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const lib = require("./lib.js");

const SHA = "0123456789abcdef0123456789abcdef01234567";
const RUN = { id: "42", attempt: "1" };
const MARKER = lib.runMarker("codex-code-review", SHA, RUN);

function scratch(files = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-check-"));
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(directory, name), typeof content === "string" ? content : JSON.stringify(content));
  }
  return directory;
}

const read = (directory, name) => fs.readFileSync(path.join(directory, name), "utf8");
const comment = (extra = {}) => ({ body: "**issue (blocking):** x", commit_id: SHA, path: "a.ts", line: 3, side: "RIGHT", ...extra });

// An unresolved thread in threads.json that this review opened.
const thread = (number, extra = {}) => ({
  number,
  id: `PRRT_${number}`,
  isResolved: false,
  path: "a.ts",
  comments: { nodes: [{ author: { login: "github-actions" }, body: `<!-- codex-code-review:${SHA}:1:1 -->\nx` }] },
  ...extra,
});
const openedBy = (login, body) => ({ comments: { nodes: [{ author: { login }, body }] } });

function check(directory, { threads = [], warnings = [] } = {}) {
  return lib.check({
    directory,
    markerName: "codex-code-review",
    marker: MARKER,
    headSha: SHA,
    threadsFile: path.join(scratch({ "threads.json": threads }), "threads.json"),
    log: { warning: (message) => warnings.push(message) },
  });
}

test("the marker names the review, the head commit, the run and the attempt", () => {
  assert.equal(MARKER, `<!-- codex-code-review:${SHA}:42:1 -->`);
  assert.throws(() => lib.runMarker("Codex review", SHA, RUN), /marker must be/);
  assert.throws(() => lib.runMarker("codex-code-review", "abc", RUN), /head-sha/);
});

test("the summary and each inline comment get the marker on their first line", () => {
  const directory = scratch({ "summary.md": "Found one thing.", "comment-01.json": comment() });
  assert.equal(check(directory), 1);
  assert.equal(read(directory, "summary.md"), `${MARKER}\nFound one thing.`);
  assert.equal(JSON.parse(read(directory, "comment-01.json")).body, `${MARKER}\n**issue (blocking):** x`);
  assert.deepEqual(JSON.parse(read(directory, "resolve.json")), { threads: [] });
});

test("a review with no summary fails", () => {
  assert.throws(() => check(scratch()), /no summary/);
  assert.throws(() => check(scratch({ "summary.md": "  \n" })), /no summary/);
});

test("a text that the model started with a marker is refused", () => {
  const forged = `<!-- codex-code-review:${SHA}:1:1 -->`;
  assert.throws(() => check(scratch({ "summary.md": `\n${forged}\nx` })), /already starts with a marker/);
  assert.throws(
    () => check(scratch({ "summary.md": "x", "comment-01.json": comment({ body: `${forged}\nx` }) })),
    /already starts with a marker/,
  );
});

test("a marker quoted below the start of the summary or a comment is allowed", () => {
  const quoted = `> <!-- codex-code-review:${SHA}:1:1 -->\n> An earlier finding.`;
  const directory = scratch({ "summary.md": `Not yet addressed:\n${quoted}`, "comment-01.json": comment({ body: `x\n${quoted}` }) });
  assert.equal(check(directory), 1);
  assert.ok(read(directory, "summary.md").startsWith(`${MARKER}\n`));
});

test("an inline comment on another commit, or with no line or side, is refused", () => {
  for (const bad of [{ commit_id: "f".repeat(40) }, { line: 0 }, { side: "BOTH" }, { path: "" }, { body: "" }]) {
    assert.throws(
      () => check(scratch({ "summary.md": "x", "comment-01.json": comment(bad) })),
      /not a valid inline comment/,
      JSON.stringify(bad),
    );
  }
});

test("a multi-line comment needs a start line before its line and a start side", () => {
  const ok = scratch({ "summary.md": "x", "comment-01.json": comment({ start_line: 1, start_side: "RIGHT" }) });
  assert.equal(check(ok), 1);
  for (const bad of [{ start_line: 3, start_side: "RIGHT" }, { start_line: 1 }, { start_line: null, start_side: "RIGHT" }]) {
    assert.throws(
      () => check(scratch({ "summary.md": "x", "comment-01.json": comment(bad) })),
      /start_/,
      JSON.stringify(bad),
    );
  }
});

test("a comment whose start line and side are both null is a single-line comment, posted without them", () => {
  const directory = scratch({ "summary.md": "x", "comment-01.json": comment({ start_line: null, start_side: null }) });
  assert.equal(check(directory), 1);
  const written = JSON.parse(read(directory, "comment-01.json"));
  assert.ok(!("start_line" in written) && !("start_side" in written));
});

test("a structured comment whose range runs backwards becomes a comment on its last line", () => {
  const directory = scratch();
  lib.writeStructured(directory, {
    comments: [{ path: "a.ts", line: 3, side: "RIGHT", start_line: 5, start_side: "RIGHT", body: "x" }],
    summary: "x",
    resolve: [],
  }, SHA);
  const written = JSON.parse(read(directory, "comment-001.json"));
  assert.ok(!("start_line" in written));
  assert.equal(check(directory), 1);
});

test("a nominated number is replaced with that thread's ID, and the thread is listed in the summary", () => {
  const directory = scratch({ "summary.md": "Nothing new.\n", "resolve.json": { threads: [{ thread: 2, reason: "Fixed in abc." }] } });
  const warnings = [];
  check(directory, { threads: [thread(1), thread(2, { path: "src/b.ts" }), thread(3)], warnings });
  assert.deepEqual(JSON.parse(read(directory, "resolve.json")), { threads: [{ id: "PRRT_2", reason: "Fixed in abc." }] });
  assert.equal(read(directory, "summary.md"), `${MARKER}\nNothing new.\n\n### Threads to resolve\n\n- \`src/b.ts\` (PRRT_2): Fixed in abc.`);
  assert.deepEqual(warnings, []);
});

test("a nomination of a thread that this review may not resolve is dropped and reported, and the review still passes", () => {
  const marked = `<!-- codex-code-review:${SHA}:1:1 -->\nx`;
  const cases = {
    "Thread 9: no thread in `threads.json` has that number.": thread(1),
    "Thread 9, `a.ts` (PRRT_9): it is already resolved.": thread(9, { isResolved: true }),
    "Thread 9, `a.ts` (PRRT_9): its first comment is not from the codex-code-review review.": thread(9, openedBy("github-actions", "<!-- opencode-code-review:a:1:1 -->\nx")),
    "Thread 9, `a.ts` (PRRT_9): its first comment is from scrooge.": thread(9, openedBy("scrooge", marked)),
    "Thread 9, `a.ts` (PRRT_9): its first comment is from nobody.": thread(9, { comments: { nodes: [{ author: null, body: marked }] } }),
  };
  for (const [line, only] of Object.entries(cases)) {
    const directory = scratch({ "summary.md": "x", "comment-01.json": comment(), "resolve.json": { threads: [{ thread: 9, reason: "Fixed." }] } });
    const warnings = [];
    assert.equal(check(directory, { threads: [only], warnings }), 1, line);
    assert.deepEqual(JSON.parse(read(directory, "resolve.json")), { threads: [] }, line);
    assert.equal(read(directory, "summary.md"), `${MARKER}\nx\n\n### Threads nominated in error\n\n- ${line}`);
    assert.deepEqual(warnings, [`A nomination to resolve a thread was dropped. ${line}`]);
  }
});

test("the other nominations are still accepted when one is dropped", () => {
  const directory = scratch({
    "summary.md": "x",
    "resolve.json": { threads: [{ thread: 7, reason: "Fixed." }, { thread: 1, reason: "Fixed in abc." }] },
  });
  check(directory, { threads: [thread(1)] });
  assert.deepEqual(JSON.parse(read(directory, "resolve.json")), { threads: [{ id: "PRRT_1", reason: "Fixed in abc." }] });
  assert.equal(
    read(directory, "summary.md"),
    `${MARKER}\nx\n\n### Threads to resolve\n\n- \`a.ts\` (PRRT_1): Fixed in abc.\n\n### Threads nominated in error\n\n- Thread 7: no thread in \`threads.json\` has that number.`,
  );
});

test("a thread nominated twice is listed once, with the first reason", () => {
  const twice = [{ thread: 1, reason: "First." }, { thread: 1, reason: "Second." }];
  const directory = scratch({ "summary.md": "x", "resolve.json": { threads: twice } });
  const warnings = [];
  check(directory, { threads: [thread(1)], warnings });
  assert.deepEqual(JSON.parse(read(directory, "resolve.json")), { threads: [{ id: "PRRT_1", reason: "First." }] });
  assert.equal(read(directory, "summary.md").split("PRRT_1").length, 2);
  assert.deepEqual(warnings, []);

  const unknown = scratch({ "summary.md": "x", "resolve.json": { threads: twice } });
  check(unknown, { warnings });
  assert.equal(warnings.length, 1, "a repeated bad nomination is reported twice");
});

test("a line break is written as an escape sequence in a path and as a space in a reason, so that the list item stays on one line", () => {
  const directory = scratch({ "summary.md": "x", "resolve.json": { threads: [{ thread: 1, reason: "Fixed.\n\n# Heading\r\n- item" }] } });
  check(directory, { threads: [thread(1, { path: "a\n# b.ts" })] });
  assert.ok(read(directory, "summary.md").endsWith("\n\n- `a\\n# b.ts` (PRRT_1): Fixed. # Heading - item"));
});

test("in a code span, backticks and spaces are kept and a line break is written as an escape sequence", () => {
  const cases = {
    "a.ts": "`a.ts`",
    "a  b.ts": "`a  b.ts`",
    "a`b.ts": "``a`b.ts``",
    "a``[x](y)`.ts": "```a``[x](y)`.ts```",
    "`a.ts": "`` `a.ts ``",
    "a.ts`": "`` a.ts` ``",
    " a.ts ": "`  a.ts  `",
    "a\r\nb.ts": "`a\\r\\nb.ts`",
  };
  for (const [text, span] of Object.entries(cases)) assert.equal(lib.codeSpan(text), span);
});

test("a review with a malformed resolve.json fails", () => {
  const nominate = (resolve) => () => check(scratch({ "summary.md": "x", "resolve.json": resolve }), { threads: [thread(1)] });
  assert.throws(nominate("{"), /resolve\.json is not JSON/);
  for (const bad of ["null", [], { threads: {} }]) {
    assert.throws(nominate(bad), /resolve\.json is not a list of threads/, JSON.stringify(bad));
  }
  for (const bad of [null, { reason: "x" }, { thread: 0, reason: "x" }, { thread: 1.5, reason: "x" }, { thread: "1", reason: "x" }, { id: "PRRT_1", reason: "x" }, { thread: 1 }, { thread: 1, reason: " " }]) {
    assert.throws(nominate({ threads: [bad] }), /`thread` is not a positive whole number, or that has no `reason`/, JSON.stringify(bad));
  }
});

test("a review fails if threads.json is missing, is not a JSON list, or has a thread with no ID or an invalid or repeated number, even with no nominations", () => {
  assert.throws(() => check(scratch({ "summary.md": "x" }), { threads: "{" }), /Could not read the review threads/);
  assert.throws(() => check(scratch({ "summary.md": "x" }), { threads: { threads: [] } }), /not a list of review threads/);
  for (const bad of [null, thread(0), thread("1"), thread(1, { id: undefined }), thread(1, { id: " " })]) {
    assert.throws(() => check(scratch({ "summary.md": "x" }), { threads: [bad] }), /`number` is not a positive whole number, or that has no `id`/, JSON.stringify(bad));
  }
  assert.throws(() => check(scratch({ "summary.md": "x" }), { threads: [thread(1), thread(1, { id: "PRRT_2" })] }), /two threads with the number 1/);
  const missing = { directory: scratch({ "summary.md": "x" }), markerName: "codex-code-review", marker: MARKER, headSha: SHA, threadsFile: path.join(scratch(), "threads.json") };
  assert.throws(() => lib.check(missing), /Could not read the review threads/);
});

test("a structured review is written as numbered comment files on the head commit", () => {
  const directory = scratch();
  lib.writeStructured(directory, {
    comments: [
      { path: "a.ts", line: 3, side: "RIGHT", start_line: null, start_side: null, body: "one" },
      { path: "b.ts", line: 9, side: "LEFT", start_line: 7, start_side: "LEFT", body: "two" },
    ],
    summary: "Two findings.",
    resolve: [{ thread: 1, reason: "Fixed." }],
  }, SHA);
  assert.deepEqual(JSON.parse(read(directory, "comment-001.json")), { body: "one", commit_id: SHA, path: "a.ts", line: 3, side: "RIGHT" });
  assert.deepEqual(JSON.parse(read(directory, "comment-002.json")), {
    body: "two", commit_id: SHA, path: "b.ts", line: 9, side: "LEFT", start_line: 7, start_side: "LEFT",
  });
  assert.equal(read(directory, "summary.md"), "Two findings.");
  assert.deepEqual(JSON.parse(read(directory, "resolve.json")), { threads: [{ thread: 1, reason: "Fixed." }] });
});

test("a structured comment with a start line and no start side takes the comment's side", () => {
  const directory = scratch();
  lib.writeStructured(directory, {
    comments: [{ path: "a.ts", line: 9, side: "LEFT", start_line: 7, start_side: null, body: "x" }],
    summary: "x",
    resolve: [],
  }, SHA);
  const written = JSON.parse(read(directory, "comment-001.json"));
  assert.equal(written.start_side, "LEFT");
  assert.equal(check(directory), 1);
});

test("a structured review that is missing a field, or a directory that already has files, is refused", () => {
  assert.throws(() => lib.writeStructured(scratch(), { comments: [], resolve: [] }, SHA), /no summary/);
  assert.throws(() => lib.writeStructured(scratch(), { summary: "x", resolve: [] }, SHA), /no list of comments/);
  assert.throws(() => lib.writeStructured(scratch({ "summary.md": "old" }), { comments: [], summary: "x", resolve: [] }, SHA), /not empty/);
});
