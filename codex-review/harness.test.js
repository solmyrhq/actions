"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const HERE = __dirname;
const CONFIG = fs.readFileSync(path.join(HERE, "config.toml"), "utf8");
const SCHEMA = JSON.parse(fs.readFileSync(path.join(HERE, "output-schema.json"), "utf8"));

// Returns the `key = value` lines of one TOML table, without comments.
function table(name) {
  const lines = CONFIG.split("\n");
  const start = name === "" ? 0 : lines.indexOf(`[${name}]`) + 1;
  assert.ok(start > 0 || name === "", `config.toml has no [${name}] table`);
  const entries = {};
  for (const line of lines.slice(start)) {
    if (line.startsWith("[")) break;
    const match = /^([a-z_]+) = (.+)$/.exec(line);
    if (match) entries[match[1]] = match[2];
  }
  return entries;
}

test("commands run under the review profile, which extends the read-only one, and Codex never stops to ask", () => {
  const top = table("");
  assert.equal(top.default_permissions, '"review"');
  assert.equal(top.approval_policy, '"never"');
  assert.equal(table("permissions.review").extends, '":read-only"');
});

// Codex 0.165.0 prefers default_permissions to a sandbox_mode in the same
// file, so a sandbox_mode here would only mislead a reader.
test("no sandbox_mode replaces the review profile", () => {
  assert.doesNotMatch(CONFIG, /^sandbox_mode\b/m);
});

// The workflow appends the deny rule for the Bun install cache to the end of
// the file.
test("the review profile's filesystem table is the last table in the file", () => {
  const tables = CONFIG.split("\n").filter((line) => line.startsWith("["));
  assert.equal(tables.at(-1), "[permissions.review.filesystem]");
  assert.deepEqual(table("permissions.review.filesystem"), {});
});

test("the pull request's AGENTS.md is not read as instructions", () => {
  assert.equal(table("").project_doc_max_bytes, "0");
});

test("nothing leaves the runner except the model's requests", () => {
  assert.equal(table("").web_search, '"disabled"');
  assert.equal(table("analytics").enabled, "false");
  assert.equal(table("feedback").enabled, "false");
  assert.equal(table("history").persistence, '"none"');
  const features = table("features");
  for (const feature of ["apps", "plugins", "remote_plugin", "hooks", "memories", "browser_use", "computer_use", "image_generation"]) {
    assert.equal(features[feature], "false", `features.${feature} is not off`);
  }
});

test("Codex starts no daemon that could outlive the job", () => {
  assert.equal(table("features").daemon_auto_start, "false");
});

test("commands that the model runs do not inherit the proxy key", () => {
  const policy = table("shell_environment_policy");
  assert.equal(policy.inherit, '"core"');
  assert.equal(policy.ignore_default_excludes, "false");
});

test("the provider is CLIProxyAPI over the Responses API, with its key from the environment", () => {
  assert.equal(table("").model_provider, '"cliproxy"');
  const provider = table("model_providers.cliproxy");
  assert.equal(provider.env_key, '"CLIPROXY_API_KEY"');
  assert.equal(provider.wire_api, '"responses"');
  assert.equal(provider.supports_websockets, "false");
  assert.equal(provider.base_url, undefined, "the workflow passes base_url, so the file must not");
});

test("every object in the output schema is closed and requires all of its properties", () => {
  const visit = (node, where) => {
    if (node.type === "object") {
      assert.equal(node.additionalProperties, false, `${where} allows extra properties`);
      assert.deepEqual([...node.required].sort(), Object.keys(node.properties).sort(), `${where} does not require every property`);
      for (const [key, child] of Object.entries(node.properties)) visit(child, `${where}.${key}`);
    }
    if (node.type === "array") visit(node.items, `${where}[]`);
  };
  visit(SCHEMA, "review");
});

test("the schema refuses what review-check refuses, using only keywords that strict structured output accepts", () => {
  const comment = SCHEMA.properties.comments.items.properties;
  assert.equal(comment.line.minimum, 1);
  assert.equal(comment.start_line.minimum, 1);
  const nomination = SCHEMA.properties.resolve.items.properties;
  assert.deepEqual(nomination.thread, { type: "integer", minimum: 1 });
  const texts = [comment.path, comment.body, SCHEMA.properties.summary, nomination.reason];
  for (const text of texts) assert.equal(text.pattern, "\\S");
  // OpenAI's strict structured-output mode fails the request on a keyword
  // that it does not support, such as minLength, maxLength, allOf or if.
  assert.doesNotMatch(JSON.stringify(SCHEMA), /"(minLength|maxLength|allOf|if|then)"/);
});

test("the prompt names the skill and says the run is in CI in Codex", () => {
  const prompt = fs.readFileSync(path.join(HERE, "prompt.md"), "utf8");
  assert.match(prompt, /^\$exhaustive-review /);
  assert.match(prompt, /running in CI in Codex/);
  assert.match(prompt, /`references\/ci-codex\.md`/);
});

test("the action outputs its own directory from a step", () => {
  const action = fs.readFileSync(path.join(HERE, "action.yml"), "utf8");
  assert.doesNotMatch(action, /value: \$\{\{ github\.action_path \}\}/);
  assert.match(action, /value: \$\{\{ steps\.locate\.outputs\.path \}\}/);
  assert.ok(action.includes('echo "path=$GITHUB_ACTION_PATH" >> "$GITHUB_OUTPUT"'));
});
