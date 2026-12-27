"use strict";

// Checks the files that a model wrote for a review, and adds this run's
// marker to each of them. A model run exits 0 even when it wrote nothing
// usable, so this is what fails the job instead. The publish job trusts these
// files, and finds its own comments again by the marker.

const fs = require("node:fs");
const path = require("node:path");
const { hyphenatedName } = require("../toolkit/action.js");

const SIDES = ["RIGHT", "LEFT"];

const BOT = { graphql: "github-actions", rest: "github-actions[bot]" };

const validateMarkerName = (name) => hyphenatedName("marker", name, "codex-code-review");

function validateSha(sha) {
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error(`head-sha must be a full commit SHA: ${JSON.stringify(sha)}`);
  }
  return sha;
}

// `run` comes from `currentRun()`.
function runMarker(name, headSha, run) {
  return `<!-- ${validateMarkerName(name)}:${validateSha(headSha)}:${run.id}:${run.attempt} -->`;
}

const isPositiveInteger = (value) => Number.isInteger(value) && value > 0;
const isNonEmptyString = (value) => typeof value === "string" && value.trim() !== "";

// The model in an OpenCode review may copy the shape of
// codex-review/output-schema.json, where a single-line comment has a null
// start_line and start_side.
const hasStart = (comment) => (comment.start_line ?? null) !== null || (comment.start_side ?? null) !== null;

// Returns the comment to post to GitHub, with no start keys if it is a
// single-line comment.
function postable(comment) {
  if (hasStart(comment)) return comment;
  const { start_line: _line, start_side: _side, ...rest } = comment;
  return rest;
}

function commentProblem(comment, headSha) {
  if (comment === null || typeof comment !== "object" || Array.isArray(comment)) return "is not an object";
  if (!isNonEmptyString(comment.body)) return "has no body";
  if (comment.commit_id !== headSha) return "is not on the head commit";
  if (!isNonEmptyString(comment.path)) return "has no path";
  if (!isPositiveInteger(comment.line)) return "has no line";
  if (!SIDES.includes(comment.side)) return "has no side";
  if (hasStart(comment)) {
    if (!isPositiveInteger(comment.start_line) || comment.start_line >= comment.line) return "has a start_line that is not before its line";
    if (!SIDES.includes(comment.start_side)) return "has a start_line with no start_side";
  }
  return undefined;
}

function resolveProblem(resolve) {
  if (resolve === null || typeof resolve !== "object" || !Array.isArray(resolve.threads)) return "is not a list of threads";
  for (const nomination of resolve.threads) {
    if (!isPositiveInteger(nomination?.thread) || !isNonEmptyString(nomination.reason)) {
      return "has a nomination whose `thread` is not a positive whole number, or that has no `reason`";
    }
  }
  return undefined;
}

// Returns why the `markerName` review must not resolve a thread, or undefined
// if it may. `thread` has the shape that GitHub's GraphQL API returns.
function threadRefusal(thread, markerName) {
  const first = thread?.comments?.nodes?.[0];
  if (thread?.isResolved === true) return "it is already resolved";
  if (thread?.isResolved !== false) return "it is not a review thread";
  if (first?.author?.login !== BOT.graphql) return `its first comment is from ${first?.author?.login ?? "nobody"}`;
  if (!(first.body ?? "").startsWith(`<!-- ${markerName}:`)) return `its first comment is not from the ${markerName} review`;
  return undefined;
}

// Returns a Map of the threads in `file`, keyed by thread number.
function readThreads(file) {
  let threads;
  try {
    threads = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Could not read the review threads in ${file}: ${error.message}`);
  }
  if (!Array.isArray(threads)) throw new Error(`${file} is not a list of review threads.`);
  const byNumber = new Map();
  for (const thread of threads) {
    if (!isPositiveInteger(thread?.number) || !isNonEmptyString(thread.id)) {
      throw new Error(`${file} has a thread whose \`number\` is not a positive whole number, or that has no \`id\`.`);
    }
    if (byNumber.has(thread.number)) throw new Error(`${file} has two threads with the number ${thread.number}.`);
    byNumber.set(thread.number, thread);
  }
  return byNumber;
}

const oneLine = (text) => String(text).replace(/\s+/g, " ").trim();

// Returns `text` as a Markdown code span on one line. If a span starts and ends
// with a space, a Markdown renderer removes one space from each end.
function codeSpan(text) {
  const line = String(text).replace(/\r/g, "\\r").replace(/\n/g, "\\n");
  const runs = line.match(/`+/g) ?? [];
  const delimiter = "`".repeat(Math.max(0, ...runs.map((run) => run.length)) + 1);
  const padding = /^`|`$|^ .* $/.test(line) ? " " : "";
  return `${delimiter}${padding}${line}${padding}${delimiter}`;
}

const describe = (thread) => `${codeSpan(thread.path)} (${thread.id})`;

// Looks up each nominated number in `threads`. Returns the threads to resolve
// and, for each dropped nomination, a line that gives the reason.
function chooseThreads(nominations, threads, markerName) {
  const accepted = [];
  const dropped = [];
  const seen = new Set();
  for (const { thread: number, reason } of nominations) {
    if (seen.has(number)) continue;
    seen.add(number);
    const thread = threads.get(number);
    if (thread === undefined) {
      dropped.push(`Thread ${number}: no thread in \`threads.json\` has that number.`);
      continue;
    }
    const why = threadRefusal(thread, markerName);
    if (why === undefined) accepted.push({ thread, reason });
    else dropped.push(`Thread ${number}, ${describe(thread)}: ${why}.`);
  }
  return { accepted, dropped };
}

const section = (heading, lines) => (lines.length === 0 ? "" : `\n\n### ${heading}\n\n${lines.map((line) => `- ${line}`).join("\n")}`);

// Writes a structured review, such as the final message of `codex exec
// --output-schema`, as the files that check() reads.
function writeStructured(directory, review, headSha) {
  if (review === null || typeof review !== "object") throw new Error("The review is not a JSON object.");
  if (!Array.isArray(review.comments)) throw new Error("The review has no list of comments.");
  if (!Array.isArray(review.resolve)) throw new Error("The review has no list of threads to resolve.");
  if (typeof review.summary !== "string") throw new Error("The review has no summary.");
  if (fs.readdirSync(directory).length > 0) throw new Error(`${directory} is not empty.`);

  review.comments.forEach((comment, index) => {
    const file = { body: comment?.body, commit_id: headSha, path: comment?.path, line: comment?.line, side: comment?.side };
    // These rules can't be written in codex-review/output-schema.json:
    // start_side is required if start_line is set, and start_line is before line.
    const start = comment?.start_line;
    if (Number.isInteger(start) && Number.isInteger(comment?.line) && start < comment.line) {
      file.start_line = start;
      file.start_side = comment.start_side ?? comment.side;
    }
    const name = `comment-${String(index + 1).padStart(3, "0")}.json`;
    fs.writeFileSync(path.join(directory, name), `${JSON.stringify(file, null, 4)}\n`);
  });
  fs.writeFileSync(path.join(directory, "summary.md"), review.summary);
  fs.writeFileSync(path.join(directory, "resolve.json"), `${JSON.stringify({ threads: review.resolve }, null, 4)}\n`);
}

// Checks the review files in `directory` and adds `marker` to the summary and
// to every inline comment. Returns the number of inline comments.
//
// The model nominates a thread by its number in `threadsFile`, because models
// often miscopy a thread's ID. resolve.json is rewritten with the IDs.
//
// A review may quote an earlier comment, which starts with a marker. A quoted
// marker is safe only while review-publish reads a marker at the start of a
// body and nowhere else.
function check({ directory, markerName, marker, headSha, threadsFile, log }) {
  const startsWithMarker = (text) => text.trimStart().startsWith(`<!-- ${markerName}:`);
  const summaryFile = path.join(directory, "summary.md");
  const summary = fs.existsSync(summaryFile) ? fs.readFileSync(summaryFile, "utf8") : "";
  if (summary.trim() === "") throw new Error("The review wrote no summary.");
  if (startsWithMarker(summary)) throw new Error("The summary already starts with a marker.");

  const resolveFile = path.join(directory, "resolve.json");
  let resolve = { threads: [] };
  if (fs.existsSync(resolveFile) && fs.statSync(resolveFile).size > 0) {
    try {
      resolve = JSON.parse(fs.readFileSync(resolveFile, "utf8"));
    } catch {
      throw new Error("resolve.json is not JSON.");
    }
  }
  const resolveIssue = resolveProblem(resolve);
  if (resolveIssue) throw new Error(`resolve.json ${resolveIssue}.`);
  const { accepted, dropped } = chooseThreads(resolve.threads, readThreads(threadsFile), markerName);

  const commentFiles = fs.readdirSync(directory).filter((name) => /^comment-.*\.json$/.test(name)).sort();
  const comments = commentFiles.map((name) => {
    let comment;
    try {
      comment = JSON.parse(fs.readFileSync(path.join(directory, name), "utf8"));
    } catch {
      throw new Error(`${name} is not JSON.`);
    }
    const issue = commentProblem(comment, headSha);
    if (issue) throw new Error(`${name} is not a valid inline comment: it ${issue}.`);
    if (startsWithMarker(comment.body)) throw new Error(`${name} already starts with a marker.`);
    return [name, comment];
  });

  for (const line of dropped) log.warning(`A nomination to resolve a thread was dropped. ${line}`);
  const sections =
    section("Threads to resolve", accepted.map(({ thread, reason }) => `${describe(thread)}: ${oneLine(reason)}`)) +
    section("Threads nominated in error", dropped);
  fs.writeFileSync(summaryFile, `${marker}\n${sections === "" ? summary : summary.trimEnd() + sections}`);
  const threads = accepted.map(({ thread, reason }) => ({ id: thread.id, reason }));
  fs.writeFileSync(resolveFile, `${JSON.stringify({ threads }, null, 4)}\n`);
  for (const [name, comment] of comments) {
    fs.writeFileSync(path.join(directory, name), `${JSON.stringify({ ...postable(comment), body: `${marker}\n${comment.body}` }, null, 4)}\n`);
  }
  return comments.length;
}

module.exports = { BOT, validateMarkerName, validateSha, runMarker, threadRefusal, codeSpan, writeStructured, check };
