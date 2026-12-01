// Behavioural tests for main.sh.
//
// Stands up a mock axe DevHub public API, points main.sh at it via SERVER_URL,
// and asserts on what it prints and what it writes to GITHUB_OUTPUT.
//
// Run with `node --test test/`. No dependencies beyond Node itself.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SCRIPT = join(ROOT, "main.sh");
const SHA = "abc123";

// What GET /api-pub/v1/axe-watcher/gh/:sha answers with, one reply per request.
// The last reply repeats. Replaced before each run.
let replies = [];
// How many requests main.sh made to that path in the current run.
let attempts = 0;
// Every path main.sh requested in the current run.
let requested = [];
let server;
let base;
let dir;

/** A response as the backend sends it before it publishes the comparison figures. */
function commit(overrides = {}) {
  return {
    project_id: "p1",
    project_name: "My project",
    last_run_created_at: "2026-11-01T00:00:00Z",
    last_run_violation_count: 0,
    last_run_new_violation_count: 0,
    last_run_resolved_violation_count: 0,
    last_run_page_state_count: 7,
    issues_over_a11y_threshold: 0,
    difference_in_page_states: 2,
    axe_url: "/axe-watcher/projects/p1/r",
    ...overrides,
  };
}

/** A reply from the mock API: an HTTP status, a body and optional headers. */
function reply(status, body, headers = {}) {
  return { status, body, headers };
}

/**
 * Run main.sh against the mock API. Resolves to { code, out, outputs, attempts, requested }.
 * `response` is the body of a 200 reply. Set `options.replies` to send other replies,
 * and `options.env` to change the environment of main.sh.
 */
async function run(response, options = {}) {
  replies = options.replies ?? [reply(200, response)];
  attempts = 0;
  requested = [];
  const outputFile = join(dir, `output-${Math.random().toString(36).slice(2)}`);

  const childEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME ?? "/tmp",
    API_KEY: "test-key",
    SERVER_URL: base,
    COMMIT_SHA: SHA,
    PROJECT_ID: "p1",
    RETRY_COUNT: "0",
    ENABLE_A11Y_THRESHOLD: "false",
    GITHUB_OUTPUT: outputFile,
    ...options.env,
  };

  const { code, out } = await new Promise((resolve, reject) => {
    const child = spawn("bash", [SCRIPT], { env: childEnv });
    let out = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("main.sh timed out"));
    }, 30_000);

    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });

  const outputs = {};
  const written = existsSync(outputFile) ? readFileSync(outputFile, "utf8") : "";
  for (const line of written.split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) outputs[line.slice(0, at)] = line.slice(at + 1);
  }
  return { code, out, outputs, attempts, requested };
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "axe-devhub-main-"));
  server = createServer((req, res) => {
    requested.push(req.url);
    let { status, body, headers } = reply(404, { error: "not found" });
    if (req.url.startsWith(`/api-pub/v1/axe-watcher/gh/${SHA}`)) {
      ({ status, body, headers } = replies[Math.min(attempts, replies.length - 1)]);
      attempts += 1;
    }
    const payload = typeof body === "string" ? body : JSON.stringify(body);
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(payload),
      ...headers,
    });
    res.end(payload);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

// Every output the action published before the comparison figures, with its value
// for commit(). Customers wire these into their own CI steps.
const EXISTING_OUTPUTS = {
  project_id: "p1",
  project: "My project",
  created_at: "2026-11-01T00:00:00Z",
  issue_count: "0",
  new_issues: "0",
  resolved_issues: "0",
  issues_over_a11y_threshold: "0",
  page_states: "7",
};

function assertExistingOutputs(outputs, difference) {
  for (const [name, value] of Object.entries(EXISTING_OUTPUTS)) {
    assert.equal(outputs[name], value, `output ${name}`);
  }
  assert.equal(outputs.axe_url, `${base}/axe-watcher/projects/p1/r`);
  assert.equal(outputs.difference_in_page_states, String(difference));
}

describe("page state comparison figures", () => {
  test("reports both figures alongside the difference when present", async () => {
    const { code, out, outputs } = await run(
      commit({
        difference_in_page_states: 2,
        page_states_newly_scanned: 3,
        page_states_no_longer_scanned: 1,
      }),
    );

    assert.equal(code, 0, out);
    assert.match(out, /^2 more page states$/m);
    assert.match(out, /^3 page states newly scanned$/m);
    assert.match(out, /^1 page states no longer scanned$/m);
    assertExistingOutputs(outputs, 2);
    assert.equal(outputs.page_states_newly_scanned, "3");
    assert.equal(outputs.page_states_no_longer_scanned, "1");
    assert.doesNotMatch(out, /null/);
  });

  test("reports zero as a value, not as missing", async () => {
    const { code, out, outputs } = await run(
      commit({
        difference_in_page_states: 0,
        page_states_newly_scanned: 0,
        page_states_no_longer_scanned: 0,
      }),
    );

    assert.equal(code, 0, out);
    assert.match(out, /^No change in page state count$/m);
    assert.match(out, /^0 page states newly scanned$/m);
    assert.match(out, /^0 page states no longer scanned$/m);
    assert.equal(outputs.page_states_newly_scanned, "0");
    assert.equal(outputs.page_states_no_longer_scanned, "0");
  });

  // The figures are absent from older backends (omitted) and from runs the
  // backend has not computed them for (null). Either way: today's reporting.
  const absent = {
    omitted: {},
    null: { page_states_newly_scanned: null, page_states_no_longer_scanned: null },
    malformed: { page_states_newly_scanned: "abc", page_states_no_longer_scanned: "" },
  };
  const differences = [
    [2, /^2 more page states$/m],
    [-4, /^4 fewer page states$/m],
    [0, /^No change in page state count$/m],
  ];

  for (const [kind, figures] of Object.entries(absent)) {
    for (const [difference, summary] of differences) {
      test(`falls back to today's reporting when the figures are ${kind} (difference ${difference})`, async () => {
        const { code, out, outputs } = await run(
          commit({ difference_in_page_states: difference, ...figures }),
        );

        assert.equal(code, 0, out);
        assert.match(out, summary);
        assert.doesNotMatch(out, /newly scanned|no longer scanned/);
        assert.doesNotMatch(out, /null|integer expression/);
        assertExistingOutputs(outputs, difference);
        assert.equal(outputs.page_states_newly_scanned, "");
        assert.equal(outputs.page_states_no_longer_scanned, "");
        for (const value of Object.values(outputs)) assert.notEqual(value, "null");
      });
    }
  }
});

/** The two settings fields as a backend sends them when it compares the run settings. */
function settings(differ = [], notCompared = []) {
  return { settings_that_differ: differ, settings_not_compared: notCompared };
}

const STANDARD_CHANGED = {
  setting: "accessibility_standard",
  previous_run: "WCAG 2.1 AA",
  last_run: "WCAG 2.2 AA",
};

/** What main.sh printed from "Project ID:" on. The lines before it belong to the request loop. */
function results(out) {
  return out.slice(out.indexOf("Project ID:"));
}

/** Today's results for commit(), with `extra` lines before the report link. */
function todaysResults(extra = []) {
  return [
    "Project ID: p1",
    "Project name: My project",
    "Commit SHA: abc123",
    "0 violations found",
    "7 page states found",
    "0 new issues found",
    "0 issues resolved",
    "0 previous issues remain",
    "2 more page states",
    ...extra,
    `See full report at ${base}/axe-watcher/projects/p1/r`,
    "",
  ].join("\n");
}

describe("settings that differ", () => {
  // Proving test for axe-devhub-action#203.
  test("lists a changed standard with both values", async () => {
    const { code, out } = await run(commit(settings([STANDARD_CHANGED])));

    assert.equal(code, 0, out);
    assert.match(out, /^Settings that differ from the previous run:$/m);
    assert.match(
      out,
      /^- Accessibility standard: previous run WCAG 2\.1 AA, last run WCAG 2\.2 AA$/m,
    );
  });

  test("adds only the settings lines to today's output, before the report link", async () => {
    const { out } = await run(commit(settings([STANDARD_CHANGED])));

    assert.equal(
      results(out),
      todaysResults([
        "Settings that differ from the previous run:",
        "- Accessibility standard: previous run WCAG 2.1 AA, last run WCAG 2.2 AA",
      ]),
    );
  });

  test("lists each setting that differs with both values, in the order of the response", async () => {
    const { code, out } = await run(
      commit(
        settings([
          { setting: "axe_core_version", previous_run: "4.10.2", last_run: "4.11.0" },
          STANDARD_CHANGED,
          { setting: "best_practices", previous_run: false, last_run: true },
          { setting: "experimental_rules", previous_run: true, last_run: false },
          {
            setting: "rule_options",
            rule: "color-contrast",
            previous_run: null,
            last_run: { enabled: false },
          },
          { setting: "unique_urls", previous_run: "full_url", last_run: "url_without_query" },
        ]),
      ),
    );

    assert.equal(code, 0, out);
    assert.equal(
      results(out),
      todaysResults([
        "Settings that differ from the previous run:",
        "- Axe-core version: previous run 4.10.2, last run 4.11.0",
        "- Accessibility standard: previous run WCAG 2.1 AA, last run WCAG 2.2 AA",
        "- Best practices: previous run off, last run on",
        "- Experimental rules: previous run on, last run off",
        '- Run options for rule color-contrast: previous run none, last run {"enabled":false}',
        "- URL parameters: previous run Every parameter makes a separate page state, last run No parameter makes a separate page state",
      ]),
    );
    assert.doesNotMatch(out, /null/);
  });

  test("says so when no settings differ", async () => {
    const { code, out } = await run(commit(settings([], [])));

    assert.equal(code, 0, out);
    assert.equal(results(out), todaysResults(["No settings differ from the previous run"]));
  });

  test("lists the settings that could not be compared, with the run that has no value", async () => {
    const { code, out } = await run(
      commit(
        settings(
          [],
          [
            { setting: "experimental_rules", missing_in: ["previous_run"] },
            { setting: "best_practices", missing_in: ["last_run"] },
            { setting: "accessibility_standard", missing_in: ["previous_run", "last_run"] },
          ],
        ),
      ),
    );

    assert.equal(code, 0, out);
    assert.equal(
      results(out),
      todaysResults([
        "No settings differ from the previous run",
        "Settings not compared:",
        "- Experimental rules: the previous run has no value",
        "- Best practices: the last run has no value",
        "- Accessibility standard: neither run has a value",
      ]),
    );
  });

  test("lists the settings not compared after the settings that differ", async () => {
    const { out } = await run(
      commit(
        settings(
          [STANDARD_CHANGED],
          [{ setting: "experimental_rules", missing_in: ["previous_run"] }],
        ),
      ),
    );

    assert.equal(
      results(out),
      todaysResults([
        "Settings that differ from the previous run:",
        "- Accessibility standard: previous run WCAG 2.1 AA, last run WCAG 2.2 AA",
        "Settings not compared:",
        "- Experimental rules: the previous run has no value",
      ]),
    );
  });

  test("prints an empty value as none", async () => {
    const { out } = await run(
      commit(settings([{ setting: "axe_core_version", previous_run: "", last_run: "4.11.0" }])),
    );

    assert.match(out, /^- Axe-core version: previous run none, last run 4\.11\.0$/m);
  });

  test("prints a setting it does not know by its API name", async () => {
    const { out } = await run(
      commit(
        settings(
          [{ setting: "include_list", previous_run: "a", last_run: "b" }],
          [{ setting: "exclude_list", missing_in: ["last_run"] }],
        ),
      ),
    );

    assert.match(out, /^- include_list: previous run a, last run b$/m);
    assert.match(out, /^- exclude_list: the last run has no value$/m);
  });

  test("names rule options without a rule text as Run options", async () => {
    const { code, out } = await run(
      commit(
        settings(
          [{ setting: "rule_options", rule: null, previous_run: null, last_run: { enabled: false } }],
          [
            { setting: "rule_options", missing_in: ["previous_run"] },
            { setting: "rule_options", rule: "", missing_in: ["last_run"] },
            { setting: "rule_options", rule: 7, missing_in: ["previous_run", "last_run"] },
          ],
        ),
      ),
    );

    assert.equal(code, 0, out);
    assert.equal(
      results(out),
      todaysResults([
        "Settings that differ from the previous run:",
        '- Run options: previous run none, last run {"enabled":false}',
        "Settings not compared:",
        "- Run options: the previous run has no value",
        "- Run options: the last run has no value",
        "- Run options: neither run has a value",
      ]),
    );
    assert.doesNotMatch(out, /rule :/);
  });

  test("hides only a not-compared entry with a run it does not know", async () => {
    const { code, out } = await run(
      commit(
        settings(
          [STANDARD_CHANGED],
          [
            { setting: "best_practices", missing_in: ["other_run"] },
            { setting: "experimental_rules", missing_in: ["last_run"] },
            { setting: "axe_core_version", missing_in: ["previous_run", "other_run"] },
          ],
        ),
      ),
    );

    assert.equal(code, 0, out);
    assert.equal(
      results(out),
      todaysResults([
        "Settings that differ from the previous run:",
        "- Accessibility standard: previous run WCAG 2.1 AA, last run WCAG 2.2 AA",
        "Settings not compared:",
        "- Experimental rules: the last run has no value",
      ]),
    );
  });

  test("prints no not-compared heading when it hides every not-compared entry", async () => {
    const { code, out } = await run(
      commit(settings([STANDARD_CHANGED], [{ setting: "best_practices", missing_in: ["other_run"] }])),
    );

    assert.equal(code, 0, out);
    assert.equal(
      results(out),
      todaysResults([
        "Settings that differ from the previous run:",
        "- Accessibility standard: previous run WCAG 2.1 AA, last run WCAG 2.2 AA",
      ]),
    );
  });

  const lineBreaks = { "a line feed": "\n", "a carriage return": "\r", "both": "\r\n" };
  for (const [name, lineBreak] of Object.entries(lineBreaks)) {
    const spaces = " ".repeat(lineBreak.length);
    const injected = (field) => ({
      setting: "rule_options",
      rule: "r",
      previous_run: "a",
      last_run: "b",
      [field]: `${field === "setting" ? "x" : "a"}${lineBreak}::error::x`,
    });
    const expected = {
      setting: `- x${spaces}::error::x: previous run a, last run b`,
      rule: `- Run options for rule a${spaces}::error::x: previous run a, last run b`,
      last_run: `- Run options for rule r: previous run a, last run a${spaces}::error::x`,
    };

    for (const field of Object.keys(expected)) {
      test(`keeps ${field} with ${name} on one line, so it cannot start a workflow command`, async () => {
        const { out } = await run(commit(settings([injected(field)])));

        assert.ok(out.split("\n").includes(expected[field]), out);
        assert.doesNotMatch(out, /^::error::x/m);
        assert.doesNotMatch(out, /\r/);
      });
    }

    const injectedNotCompared = (field) => ({
      setting: "rule_options",
      rule: "r",
      missing_in: ["last_run"],
      [field]: `${field === "setting" ? "x" : "a"}${lineBreak}::error::x`,
    });
    const expectedNotCompared = {
      setting: `- x${spaces}::error::x: the last run has no value`,
      rule: `- Run options for rule a${spaces}::error::x: the last run has no value`,
    };

    for (const field of Object.keys(expectedNotCompared)) {
      test(`keeps ${field} of a setting not compared with ${name} on one line`, async () => {
        const { out } = await run(commit(settings([], [injectedNotCompared(field)])));

        assert.ok(out.split("\n").includes(expectedNotCompared[field]), out);
        assert.doesNotMatch(out, /^::error::x/m);
        assert.doesNotMatch(out, /\r/);
      });
    }
  }

  // The runner reads the older "##[command]" syntax anywhere in a line, not only at its start.
  test("breaks the older workflow command syntax in server values", async () => {
    const { out } = await run(
      commit(
        settings([
          {
            setting: "rule_options",
            rule: "##[error]rule",
            previous_run: "##[warning]a",
            last_run: "b",
          },
        ]),
      ),
    );

    assert.match(
      out,
      /^- Run options for rule # #\[error\]rule: previous run # #\[warning\]a, last run b$/m,
    );
    assert.doesNotMatch(out, /##\[/);
  });

  test("breaks the older workflow command syntax in the settings not compared", async () => {
    const { out } = await run(
      commit(
        settings(
          [],
          [
            { setting: "##[error]x", missing_in: ["last_run"] },
            { setting: "rule_options", rule: "##[warning]r", missing_in: ["previous_run"] },
          ],
        ),
      ),
    );

    assert.match(out, /^- # #\[error\]x: the last run has no value$/m);
    assert.match(out, /^- Run options for rule # #\[warning\]r: the previous run has no value$/m);
    assert.doesNotMatch(out, /##\[/);
  });

  test("requests only the commit status, so it asks for no AI summary", async () => {
    const { requested } = await run(commit(settings([STANDARD_CHANGED])));

    assert.equal(requested.length, 1);
    assert.ok(
      requested[0].startsWith(`/api-pub/v1/axe-watcher/gh/${SHA}`),
      `requested ${requested[0]}`,
    );
  });

  test("keeps every existing output", async () => {
    const today = await run(commit());
    const { outputs } = await run(commit(settings([STANDARD_CHANGED])));

    assert.deepEqual(outputs, today.outputs);
  });

  const verdicts = [
    ["violations without a threshold", { last_run_violation_count: 3 }, {}, 1],
    ["no violations without a threshold", {}, {}, 0],
    [
      "issues over the threshold",
      { last_run_violation_count: 5, issues_over_a11y_threshold: 2 },
      { ENABLE_A11Y_THRESHOLD: "true" },
      1,
    ],
    [
      "no issues over the threshold",
      { last_run_violation_count: 5, issues_over_a11y_threshold: 0 },
      { ENABLE_A11Y_THRESHOLD: "true" },
      0,
    ],
  ];
  for (const [name, figures, env, expected] of verdicts) {
    test(`passes or fails as today with ${name}`, async () => {
      const today = await run(commit(figures), { env });
      const withSettings = await run(commit({ ...figures, ...settings([STANDARD_CHANGED]) }), {
        env,
      });

      assert.equal(today.code, expected, today.out);
      assert.equal(withSettings.code, expected, withSettings.out);
      assert.equal(
        withSettings.out.match(/^::error::.*$/m)?.[0],
        today.out.match(/^::error::.*$/m)?.[0],
      );
    });
  }

  // Older backends omit both fields. A backend must send both or neither, so one
  // field alone, null, or anything that is not a list of entries is unreadable.
  const unreadable = {
    "both null": { settings_that_differ: null, settings_not_compared: null },
    "only the settings that differ": { settings_that_differ: [STANDARD_CHANGED] },
    "only the settings not compared": { settings_not_compared: [] },
    "settings not compared null": settings([STANDARD_CHANGED], null),
    "text instead of lists": { settings_that_differ: "abc", settings_not_compared: "abc" },
    "settings that differ as an object": settings({}, []),
    "settings not compared as an object": settings([], {}),
    "an entry that is not an object": settings([42], []),
    "an entry without a setting": settings([{ previous_run: 1, last_run: 2 }], []),
    "a setting that is not text": settings([{ setting: 7, previous_run: 1, last_run: 2 }], []),
    "a not-compared entry without missing_in": settings([], [{ setting: "best_practices" }]),
    "missing_in that is not a list": settings(
      [],
      [{ setting: "best_practices", missing_in: "previous_run" }],
    ),
    "missing_in that is empty": settings([], [{ setting: "best_practices", missing_in: [] }]),
    "a not-compared entry without a setting": settings([], [{ missing_in: ["last_run"] }]),
    "a not-compared entry that is not an object": settings([], [42]),
    "one bad entry after a good one in the settings that differ": settings(
      [STANDARD_CHANGED, 42],
      [],
    ),
    "one bad entry after a good one in the settings not compared": settings(
      [],
      [{ setting: "best_practices", missing_in: ["last_run"] }, { setting: "x" }],
    ),
  };

  test("prints today's output byte for byte when the fields are absent", async () => {
    const { code, out } = await run(commit());

    assert.equal(code, 0, out);
    assert.equal(results(out), todaysResults());
  });

  for (const [kind, fields] of Object.entries(unreadable)) {
    test(`prints today's output byte for byte with ${kind}`, async () => {
      const today = await run(commit());
      const { code, out, outputs } = await run(commit(fields));

      assert.equal(code, 0, out);
      assert.equal(out, today.out);
      assert.deepEqual(outputs, today.outputs);
    });
  }
});

describe("permission refusals", () => {
  // Proving test for results-team#508: a 403 must not use the retries.
  test("fails on the first attempt with a permission error on a 403", async () => {
    const { code, out, attempts } = await run(null, {
      replies: [reply(403, { error: "User does not have access to this project" })],
      env: { RETRY_COUNT: "3" },
    });

    assert.equal(attempts, 1, out);
    assert.equal(code, 1, out);
    assert.match(out, /^::error::Permission error \(HTTP 403\)/m);
    assert.match(out, /member of the project/);
    assert.match(out, /User does not have access to this project/);
  });

  test("fails on the first attempt with a permission error on a 401", async () => {
    const { code, out, attempts } = await run(null, {
      replies: [reply(401, { error: "Unauthorized" })],
      env: { RETRY_COUNT: "3" },
    });

    assert.equal(attempts, 1, out);
    assert.equal(code, 1, out);
    assert.match(out, /^::error::Permission error \(HTTP 401\)/m);
    assert.match(out, /valid axe Developer Hub API key/);
    assert.doesNotMatch(out, /member of the project/);
  });

  test("fails on the first attempt when a 404 says the project is not found", async () => {
    const { code, out, attempts } = await run(null, {
      replies: [reply(404, { error: "Project not found" })],
      env: { RETRY_COUNT: "3" },
    });

    assert.equal(attempts, 1, out);
    assert.equal(code, 1, out);
    assert.match(out, /Permission error \(HTTP 404\)/);
    assert.match(out, /member of the project/);
  });

  test("does not call the server without an API key", async () => {
    const { code, out, attempts } = await run(null, { env: { API_KEY: "" } });

    assert.equal(attempts, 0, out);
    assert.equal(code, 1, out);
    assert.match(out, /API_KEY required/);
    assert.doesNotMatch(out, /Permission error/);
  });
});

describe("retries", () => {
  test("keeps waiting on a 404 while the commit results are not uploaded", async () => {
    const { code, out, attempts } = await run(null, {
      replies: [
        reply(404, {
          error: "Missing git properties or no session found for commit SHA: abc123",
        }),
        reply(200, commit()),
      ],
      env: { RETRY_COUNT: "2" },
    });

    assert.equal(code, 0, out);
    assert.equal(attempts, 2, out);
  });

  test("fails after the last retry on a 404 that is not a permission error", async () => {
    const { code, out, attempts } = await run(null, {
      replies: [
        reply(404, {
          error: "Missing git properties or no session found for commit SHA: abc123",
        }),
      ],
      env: { RETRY_COUNT: "1" },
    });

    assert.equal(attempts, 2, out);
    assert.equal(code, 1, out);
    assert.doesNotMatch(out, /Permission error/);
    assert.match(out, /::error::Failed: Missing git properties/);
  });

  test("retries a 503 and then succeeds", async () => {
    const { code, out, attempts } = await run(null, {
      replies: [reply(503, { error: "Unavailable" }), reply(200, commit())],
      env: { RETRY_COUNT: "2" },
    });

    assert.equal(code, 0, out);
    assert.equal(attempts, 2, out);
    assert.match(out, /violations found/);
  });

  test("doubles the wait after each retry", async () => {
    const start = Date.now();
    const { code, out, attempts } = await run(null, {
      replies: [reply(503, { error: "Unavailable" })],
      env: { RETRY_COUNT: "2" },
    });
    const elapsed = Date.now() - start;

    assert.equal(attempts, 3, out);
    assert.equal(code, 1, out);
    assert.ok(elapsed >= 2900, `elapsed ${elapsed} ms`);
    assert.match(out, /Attempt 1 of 3 failed \(HTTP 503\)\. Retry in 1 seconds\./);
    assert.match(out, /Attempt 2 of 3 failed \(HTTP 503\)\. Retry in 2 seconds\./);
  });

  test("waits for a longer Retry-After header", async () => {
    const start = Date.now();
    const { code, out, attempts } = await run(null, {
      replies: [reply(429, { error: "Slow down" }, { "Retry-After": "2" })],
      env: { RETRY_COUNT: "1" },
    });
    const elapsed = Date.now() - start;

    assert.equal(attempts, 2, out);
    assert.equal(code, 1, out);
    assert.ok(elapsed >= 1900, `elapsed ${elapsed} ms`);
  });

  for (const status of [400, 408, 418, 500, 501, 502, 504]) {
    test(`retries an HTTP ${status}`, async () => {
      const { code, out, attempts } = await run(null, {
        replies: [reply(status, { error: "x" })],
        env: { RETRY_COUNT: "1" },
      });

      assert.equal(attempts, 2, out);
      assert.equal(code, 1, out);
      assert.doesNotMatch(out, /Permission error/);
    });
  }

  test("retries a transport failure", async () => {
    // Take a free port, then close the server so that nothing listens on it.
    const closed = createServer();
    await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const { port } = closed.address();
    await new Promise((resolve) => closed.close(resolve));

    const { code, out } = await run(null, {
      env: { SERVER_URL: `http://127.0.0.1:${port}`, RETRY_COUNT: "1" },
    });

    assert.equal(code, 1, out);
    assert.match(out, /Attempt 1 of 2 failed \(curl exit code 7\)/);
    assert.match(out, /::error::Failed request: /);
  });

  test("rejects a RETRY_COUNT that is not a whole number", async () => {
    const { code, out, attempts } = await run(null, { env: { RETRY_COUNT: "abc" } });

    assert.equal(attempts, 0, out);
    assert.equal(code, 1, out);
    assert.match(out, /RETRY_COUNT must be a whole number/);
  });
});

describe("response body", () => {
  test("fails with a clear error when a 200 body is not a JSON object", async () => {
    const { code, out, attempts } = await run(null, {
      replies: [reply(200, "<html>oops</html>")],
    });

    assert.equal(attempts, 1, out);
    assert.equal(code, 1, out);
    assert.match(out, /not a valid JSON object/);
    assert.doesNotMatch(out, /parse error/);
  });
});
