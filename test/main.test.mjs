// Behavioural tests for main.sh.
//
// Stands up a mock axe DevHub public API, points main.sh at it via SERVER_URL,
// and asserts on what it prints and what it writes to GITHUB_OUTPUT.
//
// Run with `node --test test/*.test.mjs`. No dependencies beyond Node itself.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { runScript, startGithubMock } from "./github-mock.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SCRIPT = join(ROOT, "main.sh");
const SHA = "abc123";
const ANY_FIXED_UNIX_TIME = 1700000000;

// What GET /api-pub/v1/axe-watcher/gh/:sha answers with, one reply per request.
// The last reply repeats. Replaced before each run.
let replies = [];
// How many requests main.sh made to that path in the current run.
let attempts = 0;
// Every path main.sh requested in the current run.
let requested = [];
// Seconds the mock API adds to the shim clock on each request.
let requestSeconds = 0;
let shimDir;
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
 * Run main.sh against the mock API, answering 200 with `response` unless `options.replies` is set.
 * Resolves to { code, out, outputs, attempts, requested, waits, curlCalls, elapsedSeconds }:
 * `requested` lists every path main.sh requested, `waits` are the
 * `sleep` arguments and `elapsedSeconds` is how far the shim clock moved.
 * Options: `env` extends the environment, `requestSeconds` is added to the clock per request,
 * `curlTimesOut` ("first" or "every") fakes curl timeouts and fills `curlCalls`,
 * `random` fixes `$RANDOM`.
 */
async function run(response, options = {}) {
  replies = options.replies ?? [reply(200, response)];
  attempts = 0;
  requested = [];
  const outputFile = join(dir, `output-${Math.random().toString(36).slice(2)}`);
  shimDir = makeShims(options);
  requestSeconds = options.requestSeconds ?? 0;

  const childEnv = {
    PATH: `${shimDir}:${process.env.PATH}`,
    HOME: process.env.HOME ?? "/tmp",
    API_KEY: "test-key",
    SERVER_URL: base,
    COMMIT_SHA: SHA,
    PROJECT_ID: "p1",
    RETRY_COUNT: "0",
    ENABLE_A11Y_THRESHOLD: "false",
    GITHUB_OUTPUT: outputFile,
    ...(options.random === undefined ? {} : { BASH_ENV: join(shimDir, "fixed-random") }),
    ...options.env,
  };

  const { code, out } = await runScript(SCRIPT, childEnv);

  const outputs = {};
  const written = existsSync(outputFile) ? readFileSync(outputFile, "utf8") : "";
  for (const line of written.split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) outputs[line.slice(0, at)] = line.slice(at + 1);
  }
  const sleepsFile = join(shimDir, "sleeps");
  const waits = existsSync(sleepsFile)
    ? readFileSync(sleepsFile, "utf8").split("\n").filter(Boolean).map(Number)
    : [];
  const curlCallsFile = join(shimDir, "curl-calls");
  const curlCalls = existsSync(curlCallsFile)
    ? readFileSync(curlCallsFile, "utf8").split("\n").filter(Boolean)
    : [];
  const elapsedSeconds =
    Number(readFileSync(join(shimDir, "clock"), "utf8")) - ANY_FIXED_UNIX_TIME;
  return { code, out, outputs, attempts, requested, waits, curlCalls, elapsedSeconds };
}

function findOnPath(name) {
  for (const entry of (process.env.PATH ?? "").split(":")) {
    const candidate = join(entry, name);
    if (entry && existsSync(candidate)) return candidate;
  }
  throw new Error(`${name} not found on PATH`);
}

/**
 * Make a shim directory for the front of PATH, with a fake clock in `clock`.
 * `sleep` logs to `sleeps` and moves the clock; `date +%s` and `date -u +FORMAT` read it,
 * other `date` calls run the real one.
 * `curlTimesOut` adds a `curl` that logs to `curl-calls` and, on the first or every call,
 * moves the clock by its `--max-time` and exits 28; other calls run the real curl.
 * `random` adds a BASH_ENV file with `unset RANDOM; RANDOM=<n>`, which keeps `$RANDOM` fixed.
 */
function makeShims({ curlTimesOut, random } = {}) {
  const shims = mkdtempSync(join(dir, "shims-"));
  if (curlTimesOut) {
    const realCurl = findOnPath("curl");
    const timesOut = curlTimesOut === "every" ? "true" : `[ ! -e "${shims}/curl-timed-out" ]`;
    writeFileSync(
      join(shims, "curl"),
      `#!/bin/bash
echo "$*" >> "${shims}/curl-calls"
if ${timesOut}; then
  touch "${shims}/curl-timed-out"
  max_time=0
  previous=""
  for arg in "$@"; do
    if [ "$previous" = "--max-time" ]; then
      max_time=$arg
    fi
    previous=$arg
  done
  echo $(( $(cat "${shims}/clock") + max_time )) > "${shims}/clock"
  echo "curl: (28) Operation timed out after $((max_time * 1000)) milliseconds with 0 bytes received" >&2
  exit 28
fi
exec "${realCurl}" "$@"
`,
      { mode: 0o755 },
    );
  }
  if (random !== undefined) {
    writeFileSync(join(shims, "fixed-random"), `unset RANDOM\nRANDOM=${random}\n`);
  }
  writeFileSync(join(shims, "clock"), `${ANY_FIXED_UNIX_TIME}\n`);
  writeFileSync(
    join(shims, "sleep"),
    `#!/bin/bash
echo "$1" >> "${shims}/sleeps"
echo $(( $(cat "${shims}/clock") + $1 )) > "${shims}/clock"
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(shims, "date"),
    `#!/bin/bash
if [ "$#" -eq 1 ] && [ "$1" = "+%s" ]; then
  cat "${shims}/clock"
elif [ "$#" -eq 2 ] && [ "$1" = "-u" ] && [ "\${2:0:1}" = "+" ]; then
  clock=$(cat "${shims}/clock")
  /bin/date -u -r "$clock" "$2" 2>/dev/null || /bin/date -u -d "@$clock" "$2"
else
  exec /bin/date "$@"
fi
`,
    { mode: 0o755 },
  );
  return shims;
}

/** A reply for a commit whose results are not uploaded yet. */
function notReady() {
  return reply(404, {
    error: "Missing git properties or no session found for commit SHA: abc123",
  });
}

function assertNoInjectedWarning(out) {
  assert.ok(!out.split("\n").some((line) => line.startsWith("::warning::injected")), out);
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "axe-devhub-main-"));
  server = createServer((req, res) => {
    requested.push(req.url);
    let { status, body, headers } = reply(404, { error: "not found" });
    if (req.url.startsWith(`/api-pub/v1/axe-watcher/gh/${SHA}`)) {
      ({ status, body, headers } = replies[Math.min(attempts, replies.length - 1)]);
      attempts += 1;
      if (requestSeconds > 0) {
        const clockFile = join(shimDir, "clock");
        writeFileSync(clockFile, `${Number(readFileSync(clockFile, "utf8")) + requestSeconds}\n`);
      }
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
  return { scan_settings_that_differ: differ, scan_settings_not_compared: notCompared };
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
            rule_id: "color-contrast",
            previous_run: null,
            last_run: { enabled: false },
          },
          { setting: "run_only", previous_run: null, last_run: ["wcag2a"] },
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
        '- Run only: previous run none, last run ["wcag2a"]',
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
            { setting: "run_only", missing_in: ["previous_run"] },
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
        "- Run only: the previous run has no value",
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
          [{ setting: "rule_options", rule_id: null, previous_run: null, last_run: { enabled: false } }],
          [
            { setting: "rule_options", missing_in: ["previous_run"] },
            { setting: "rule_options", rule_id: "", missing_in: ["last_run"] },
            { setting: "rule_options", rule_id: 7, missing_in: ["previous_run", "last_run"] },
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
      rule_id: "r",
      previous_run: "a",
      last_run: "b",
      [field]: `${field === "setting" ? "x" : "a"}${lineBreak}::error::x`,
    });
    const expected = {
      setting: `- x${spaces}::error::x: previous run a, last run b`,
      rule_id: `- Run options for rule a${spaces}::error::x: previous run a, last run b`,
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
      rule_id: "r",
      missing_in: ["last_run"],
      [field]: `${field === "setting" ? "x" : "a"}${lineBreak}::error::x`,
    });
    const expectedNotCompared = {
      setting: `- x${spaces}::error::x: the last run has no value`,
      rule_id: `- Run options for rule a${spaces}::error::x: the last run has no value`,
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
            rule_id: "##[error]rule",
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
            { setting: "rule_options", rule_id: "##[warning]r", missing_in: ["previous_run"] },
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
    "both null": { scan_settings_that_differ: null, scan_settings_not_compared: null },
    "only the settings that differ": { scan_settings_that_differ: [STANDARD_CHANGED] },
    "only the settings not compared": { scan_settings_not_compared: [] },
    "settings not compared null": settings([STANDARD_CHANGED], null),
    "text instead of lists": { scan_settings_that_differ: "abc", scan_settings_not_compared: "abc" },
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

  test("keeps a 403 server message that starts a workflow command inside the error line", async () => {
    const { code, out } = await run(null, {
      replies: [reply(403, { error: "no\r\n::warning::injected" })],
      env: { RETRY_COUNT: "3" },
    });

    assert.equal(code, 1, out);
    const errors = out.split("\n").filter((line) => line.startsWith("::error::"));
    assert.equal(errors.length, 1, out);
    assert.match(errors[0], /^::error::Permission error \(HTTP 403\).*::warning::injected/);
    assertNoInjectedWarning(out);
  });

  test("fails on the first attempt with a permission error on a 401", async () => {
    const { code, out, attempts } = await run(null, {
      replies: [reply(401, { error: "Unauthorized" })],
      env: { RETRY_COUNT: "3" },
    });

    assert.equal(attempts, 1, out);
    assert.equal(code, 1, out);
    assert.match(out, /^::error::Permission error \(HTTP 401\)/m);
    assert.match(out, /valid Axe Developer Hub API key/);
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

  test("limits each request in time and retries a request that timed out", async () => {
    const { code, out, attempts, curlCalls } = await run(commit(), {
      curlTimesOut: "first",
      env: { RETRY_COUNT: "10" },
    });

    assert.equal(code, 0, out);
    assert.equal(curlCalls.length, 2, out);
    assert.equal(attempts, 1, out);
    assert.match(out, /^Attempt 1 failed \(curl exit code 28\)\. Retry in 1 seconds\.$/m);
    for (const call of curlCalls) {
      assert.match(call, /(^| )--max-time 60( |$)/);
      assert.match(call, /(^| )--connect-timeout 10( |$)/);
    }
  });

  test("stops within the budget plus the time limit of each request when every request times out", async () => {
    const budget = 1023;
    const guaranteedRequests = 11;
    const { code, out, curlCalls, elapsedSeconds } = await run(null, {
      curlTimesOut: "every",
      env: { RETRY_COUNT: "10" },
      random: 32767,
    });

    assert.equal(code, 1, out);
    assert.ok(curlCalls.length >= guaranteedRequests, out);
    assert.ok(elapsedSeconds <= budget + 60, `elapsed ${elapsedSeconds} s`);
  });

  test("doubles the wait after each retry", async () => {
    const { code, out, attempts, waits } = await run(null, {
      replies: [notReady()],
      env: { RETRY_COUNT: "2" },
    });

    assert.equal(attempts, 3, out);
    assert.equal(code, 1, out);
    assert.deepEqual(waits, [2, 4]);
    assert.match(out, /Attempt 1 failed \(HTTP 404\)\. Retry in 2 seconds\./);
    assert.match(out, /Attempt 2 failed \(HTTP 404\)\. Retry in 4 seconds\./);
  });

  for (const status of [408, 500, 502, 503, 504]) {
    test(`waits for a longer Retry-After header on an HTTP ${status}`, async () => {
      const { code, out, waits } = await run(null, {
        replies: [
          reply(status, { error: "Unavailable" }, { "Retry-After": "5" }),
          reply(200, commit()),
        ],
        env: { RETRY_COUNT: "10" },
      });

      assert.equal(code, 0, out);
      assert.deepEqual(waits, [5]);
    });
  }

  test("ignores Retry-After on a not-ready 404", async () => {
    const { code, out, waits } = await run(null, {
      replies: [
        reply(
          404,
          { error: "Missing git properties or no session found for commit SHA: abc123" },
          { "Retry-After": "30" },
        ),
        reply(200, commit()),
      ],
      env: { RETRY_COUNT: "10" },
    });

    assert.equal(code, 0, out);
    assert.deepEqual(waits, [2]);
  });

  test("fails on the first answer with the server message on a 400", async () => {
    const { code, out, attempts, waits } = await run(null, {
      replies: [reply(400, { error: "`project_id` must be a valid UUID" })],
      env: { RETRY_COUNT: "10" },
    });

    assert.equal(attempts, 1, out);
    assert.equal(code, 1, out);
    assert.deepEqual(waits, []);
    assert.ok(out.split("\n").includes("::error::Failed: `project_id` must be a valid UUID"), out);
    assert.doesNotMatch(out, /Permission error/);
  });

  test("fails on the first answer with the status and the body on a 501", async () => {
    const { code, out, attempts, waits } = await run(null, {
      replies: [reply(501, "Not Implemented")],
      env: { RETRY_COUNT: "10" },
    });

    assert.equal(attempts, 1, out);
    assert.equal(code, 1, out);
    assert.deepEqual(waits, []);
    assert.ok(out.split("\n").includes("::error::Failed request: HTTP 501 Not Implemented"), out);
    assert.doesNotMatch(out, /Permission error/);
  });

  for (const status of [408, 418, 500, 502, 504]) {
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
    assert.match(out, /Attempt 1 failed \(curl exit code 7\)/);
    assert.match(out, /::error::Failed request: curl: \(7\)/);
  });

  test("shows the status and the body of a failed request whose body is not JSON", async () => {
    const { code, out } = await run(null, {
      replies: [reply(502, "<html>Bad gateway</html>")],
      env: { RETRY_COUNT: "0" },
    });

    assert.equal(code, 1, out);
    assert.match(out, /^::error::Failed request: HTTP 502 <html>Bad gateway<\/html>$/m);
  });

  test("keeps server text that starts a workflow command inside the error line", async () => {
    const { code, out } = await run(null, {
      replies: [reply(502, "oops\n::warning::injected")],
      env: { RETRY_COUNT: "0" },
    });

    assert.equal(code, 1, out);
    assert.match(out, /^::error::Failed request: HTTP 502 oops ::warning::injected$/m);
    assertNoInjectedWarning(out);
  });

  test("keeps a server message that starts a workflow command inside the error line", async () => {
    const { code, out } = await run(null, {
      replies: [reply(503, { error: "busy\r\n::warning::injected" })],
      env: { RETRY_COUNT: "0" },
    });

    assert.equal(code, 1, out);
    assert.match(out, /^::error::Failed: busy {2}::warning::injected$/m);
    assertNoInjectedWarning(out);
  });

  test("cuts a long body in the error line to 200 characters", async () => {
    const { code, out } = await run(null, {
      replies: [reply(502, "x".repeat(300))],
      env: { RETRY_COUNT: "0" },
    });

    assert.equal(code, 1, out);
    assert.match(out, /^::error::Failed request: HTTP 502 x{200}$/m);
  });

  test("encodes a percent sign in server text so the runner does not decode it", async () => {
    const { code, out } = await run(null, {
      replies: [reply(502, "100%0A done")],
      env: { RETRY_COUNT: "0" },
    });

    assert.equal(code, 1, out);
    assert.match(out, /^::error::Failed request: HTTP 502 100%250A done$/m);
  });

  test("cuts a long server message in the error line to 200 characters", async () => {
    const { code, out } = await run(null, {
      replies: [reply(503, { error: "x".repeat(300) })],
      env: { RETRY_COUNT: "0" },
    });

    assert.equal(code, 1, out);
    assert.match(out, /^::error::Failed: x{200}$/m);
  });

  test("reports the last failure when the server message changes between retries", async () => {
    const { code, out } = await run(null, {
      replies: [reply(502, { error: "first" }), reply(503, { error: "second" })],
      env: { RETRY_COUNT: "1" },
    });

    assert.equal(code, 1, out);
    assert.match(out, /^::error::Failed: second$/m);
    assert.doesNotMatch(out, /^::error::.*first/m);
  });

  test("waits the ladder value when a 503 asks for a shorter Retry-After", async () => {
    const { code, out, waits } = await run(null, {
      replies: [
        reply(503, { error: "Unavailable" }, { "Retry-After": "0" }),
        reply(200, commit()),
      ],
      env: { RETRY_COUNT: "10" },
    });

    assert.equal(code, 0, out);
    assert.deepEqual(waits, [1]);
  });

  test("rejects a RETRY_COUNT that is not a whole number", async () => {
    const { code, out, attempts } = await run(null, { env: { RETRY_COUNT: "abc" } });

    assert.equal(attempts, 0, out);
    assert.equal(code, 1, out);
    assert.match(out, /RETRY_COUNT must be a whole number/);
  });

  test("reads a RETRY_COUNT with a leading zero as a decimal number", async () => {
    const { code, out } = await run(commit(), { env: { RETRY_COUNT: "08" } });

    assert.equal(code, 0, out);
    assert.match(out, /for about 255 seconds \(retry_count 8\)$/m);
  });

  test("rejects a RETRY_COUNT longer than 9 digits", async () => {
    const { code, out, attempts } = await run(commit(), { env: { RETRY_COUNT: "1234567890" } });

    assert.equal(attempts, 0, out);
    assert.equal(code, 1, out);
    assert.match(out, /RETRY_COUNT must be at most 9 digits long/);
  });
});

describe("server failure waits", () => {
  test("waits up to 1, 2, 4 ... seconds after repeated 503s", async () => {
    const { code, out, waits } = await run(null, {
      replies: [reply(503, { error: "Unavailable" })],
      env: { RETRY_COUNT: "6" },
      random: 32767,
    });

    assert.equal(code, 1, out);
    assert.deepEqual(waits, [1, 1, 3, 7, 15, 31]);
  });

  for (const status of [500, 503, 599]) {
    test(`waits at least half of 1, 2, 4 ... seconds after repeated HTTP ${status} answers`, async () => {
      const { code, out, waits } = await run(null, {
        replies: [reply(status, { error: "Unavailable" })],
        env: { RETRY_COUNT: "6" },
        random: 0,
      });

      assert.equal(code, 1, out);
      assert.deepEqual(waits, [1, 1, 2, 4, 8, 16, 30]);
    });
  }

  test("waits at most 60 seconds after repeated 503s", async () => {
    const { code, out, waits } = await run(null, {
      replies: [reply(503, { error: "Unavailable" })],
      env: { RETRY_COUNT: "10" },
      random: 0,
    });

    assert.equal(code, 1, out);
    assert.deepEqual(waits, [1, 1, 2, 4, 8, 16, ...Array(33).fill(30)]);
  });

  test("keeps the 2, 4, 8 second waits with no random part on a 408", async () => {
    const { code, out, waits } = await run(null, {
      replies: [reply(408, { error: "Request timeout" })],
      env: { RETRY_COUNT: "3" },
      random: 32767,
    });

    assert.equal(code, 1, out);
    assert.deepEqual(waits, [2, 4, 8]);
  });

  test("starts the server failure waits at 1 second again after a not-ready answer", async () => {
    const unavailable = reply(503, { error: "Unavailable" });
    const { code, out, waits } = await run(null, {
      replies: [unavailable, unavailable, notReady(), unavailable, reply(200, commit())],
      env: { RETRY_COUNT: "10" },
      random: 32767,
    });

    assert.equal(code, 0, out);
    assert.deepEqual(waits, [1, 1, 8, 1]);
  });
});

const THROTTLE_ERROR = /^::error title=Axe Developer Hub API rate limit::/m;

/**
 * The throttling error after `throttledSeconds` of 429 waits; `allWaits` sets its stop time.
 * `zeroWaitReason` explains the stop when nothing was waited.
 */
function throttleErrorLine(
  throttledSeconds,
  allWaits,
  zeroWaitReason = "The requested wait is longer than the action can wait",
) {
  const stoppedAt = new Date((ANY_FIXED_UNIX_TIME + allWaits) * 1000)
    .toISOString()
    .replace(".000Z", "Z");
  const stop =
    throttledSeconds > 0
      ? `The action waited ${throttledSeconds} seconds and stopped at ${stoppedAt}.`
      : `${zeroWaitReason}, so it stopped at ${stoppedAt}.`;
  return (
    "::error title=Axe Developer Hub API rate limit::" +
    "The Axe Developer Hub API refused the requests because too many were sent (HTTP 429). " +
    `${stop} Re-run the job later. If this keeps happening, contact Deque Support and include this message.`
  );
}

function sum(numbers) {
  return numbers.reduce((a, b) => a + b, 0);
}

describe("polling budget", () => {
  test("polls a not-ready 404 at most 15 s apart and succeeds", async () => {
    const { code, waits, attempts } = await run(null, {
      replies: [...Array(5).fill(notReady()), reply(200, commit())],
      env: { RETRY_COUNT: "10" },
    });

    assert.equal(code, 0);
    assert.equal(attempts, 6);
    assert.deepEqual(waits, [2, 4, 8, 15, 15]);
  });

  test("stops at the budget for RETRY_COUNT 6", async () => {
    const { code, out, waits } = await run(null, {
      replies: [notReady()],
      env: { RETRY_COUNT: "6" },
    });

    assert.equal(code, 1);
    assert.deepEqual(waits, [2, 4, 8, 15, 15, 15]);
    assert.match(out, /::error::Failed: Missing git properties/);
    assert.doesNotMatch(out, /throttl/i);
    assert.doesNotMatch(out, THROTTLE_ERROR);
  });

  test("keeps retry_count retries when each request takes a second", async () => {
    const { attempts, waits } = await run(null, {
      replies: [notReady()],
      env: { RETRY_COUNT: "1" },
      requestSeconds: 1,
    });

    assert.equal(attempts, 2);
    assert.deepEqual(waits, [2]);
  });

  const budgets = [
    [0, 1, []],
    [1, 2, [2]],
    [2, 3, [2, 4]],
    [5, 6, [2, 4, 8, 15, 15]],
    [6, 7, [2, 4, 8, 15, 15, 15]],
    [10, 71, [2, 4, 8, ...Array(67).fill(15)]],
  ];
  for (const [retryCount, expectedAttempts, expectedWaits] of budgets) {
    test(`makes at least RETRY_COUNT retries and waits while the next wait fits the budget, for RETRY_COUNT ${retryCount}`, async () => {
      const { attempts, waits } = await run(null, {
        replies: [notReady()],
        env: { RETRY_COUNT: String(retryCount) },
      });

      assert.equal(attempts, expectedAttempts);
      assert.deepEqual(waits, expectedWaits);
    });
  }

  test("logs the budget at the start", async () => {
    const { code, out } = await run(commit(), { env: { RETRY_COUNT: "5" } });

    assert.equal(code, 0, out);
    assert.match(out, /for about 31 seconds \(retry_count 5\)$/m);
  });

  test("logs the budget for RETRY_COUNT 12", async () => {
    const { code, out } = await run(commit(), { env: { RETRY_COUNT: "12" } });

    assert.equal(code, 0, out);
    assert.match(out, /for about 2223 seconds \(retry_count 12\)$/m);
  });

  test("computes the budget for a very large RETRY_COUNT", async () => {
    const { code, out } = await run(commit(), { env: { RETRY_COUNT: "100000000" } });

    assert.equal(code, 0, out);
    assert.match(out, /for about 59999995023 seconds \(retry_count 100000000\)$/m);
  });
});

/** A 429 as the API sends it, with the Retry-After interval in whole seconds. */
function throttled(seconds) {
  return reply(
    429,
    { error: "Too many requests. Retry after the Retry-After interval." },
    { "Retry-After": String(seconds), "Cache-Control": "no-store" },
  );
}

describe("throttling", () => {
  test("waits at least Retry-After and less than twice it, then succeeds", async () => {
    const { code, waits, outputs } = await run(null, {
      replies: [throttled(60), reply(200, commit())],
      env: { RETRY_COUNT: "10" },
    });

    assert.equal(code, 0);
    assert.equal(waits.length, 1);
    assert.ok(waits[0] >= 60 && waits[0] < 120, `wait ${waits[0]}`);
    assert.equal(outputs.issue_count, "0");
  });

  test("stops after at most 300 s of throttling with a plain error", async () => {
    const { code, out, waits, outputs } = await run(null, {
      replies: [throttled(60)],
      env: { RETRY_COUNT: "10" },
    });

    assert.equal(code, 1);
    assert.ok(waits.length >= 2, `waits ${waits}`);
    assert.ok(sum(waits) <= 300);
    for (const w of waits) assert.ok(w >= 60 && w < 120, `wait ${w}`);
    assert.ok(out.split("\n").includes(throttleErrorLine(sum(waits), sum(waits))), out);
    assert.doesNotMatch(out, /Retry after the Retry-After interval/);
    assert.equal(outputs.issue_count, undefined);
  });

  test("spreads the waits", async () => {
    const runs = [];
    for (let i = 0; i < 3; i++) {
      runs.push(
        (await run(null, { replies: [throttled(60)], env: { RETRY_COUNT: "10" } })).waits,
      );
    }

    const identical = runs.every((waits) => waits.join() === runs[0].join());
    const distinct = new Set(runs.flat());
    assert.ok(!identical || distinct.size > 1, `waits ${JSON.stringify(runs)}`);
  });

  test("falls back to its own base when Retry-After is not whole seconds", async () => {
    const { code, waits } = await run(null, {
      replies: [
        reply(
          429,
          { error: "Too many requests." },
          { "Retry-After": "Wed, 21 Oct 2026 07:28:00 GMT" },
        ),
        reply(200, commit()),
      ],
      env: { RETRY_COUNT: "10" },
    });

    assert.equal(code, 0);
    assert.equal(waits.length, 1);
    assert.ok(waits[0] >= 2 && waits[0] < 4, `wait ${waits[0]}`);
  });

  test("resets the refusal count after a non-429 reply and doubles the base on each refusal", async () => {
    const dated = () =>
      reply(
        429,
        { error: "Too many requests." },
        { "Retry-After": "Wed, 21 Oct 2026 07:28:00 GMT" },
      );
    const { code, waits } = await run(null, {
      replies: [dated(), dated(), notReady(), dated(), reply(200, commit())],
      env: { RETRY_COUNT: "10" },
    });

    assert.equal(code, 0);
    assert.equal(waits.length, 4);
    assert.ok(waits[0] >= 2 && waits[0] < 4, `wait ${waits[0]}`);
    assert.ok(waits[1] >= 4 && waits[1] < 8, `wait ${waits[1]}`);
    assert.equal(waits[2], 8);
    assert.ok(waits[3] >= 2 && waits[3] < 4, `wait ${waits[3]}`);
  });

  test("cuts the random part so that a long Retry-After still fits the cap", async () => {
    const { code, out, waits } = await run(null, {
      replies: [throttled(200), reply(200, commit())],
      env: { RETRY_COUNT: "10" },
      random: 32767,
    });

    assert.equal(code, 0, out);
    assert.equal(waits.length, 1);
    assert.ok(waits[0] >= 200 && waits[0] <= 300, `wait ${waits[0]}`);
    assert.doesNotMatch(out, THROTTLE_ERROR);
  });

  test("cuts the random part to what is left of the cap after earlier waits", async () => {
    const { code, out, waits } = await run(null, {
      replies: [throttled(50), throttled(51), throttled(60), reply(200, commit())],
      env: { RETRY_COUNT: "10" },
      random: 32767,
    });

    assert.equal(code, 0, out);
    assert.deepEqual(waits.slice(0, 2), [99, 101]);
    assert.equal(waits.length, 3);
    assert.ok(waits[2] >= 60 && waits[2] <= 100, `wait ${waits[2]}`);
    assert.doesNotMatch(out, THROTTLE_ERROR);
  });

  test("stops at once when Retry-After does not fit the cap", async () => {
    const { code, out, waits } = await run(null, {
      replies: [throttled(400)],
      env: { RETRY_COUNT: "10" },
    });

    assert.equal(code, 1);
    assert.deepEqual(waits, []);
    assert.ok(out.split("\n").includes(throttleErrorLine(0, 0)), out);
  });

  test("prints the throttling error when Retry-After does not fit the cap after a not-ready answer", async () => {
    const { code, out, waits } = await run(null, {
      replies: [notReady(), throttled(400)],
      env: { RETRY_COUNT: "1" },
    });

    assert.equal(code, 1, out);
    assert.ok(out.split("\n").includes(throttleErrorLine(0, sum(waits))), out);
    assert.doesNotMatch(out, /::error::Failed/);
  });

  test("prints the last failure that was not a 429 when the budget runs out on a 429", async () => {
    const { code, out } = await run(null, {
      replies: [reply(502, "<html>Bad gateway</html>"), throttled(60)],
      env: { RETRY_COUNT: "1" },
    });

    assert.equal(code, 1, out);
    assert.match(out, /^::error::Failed request: HTTP 502 <html>Bad gateway<\/html>$/m);
    assert.doesNotMatch(out, THROTTLE_ERROR);
  });

  test("stops at once on a 429 when the budget is zero", async () => {
    const { code, out, waits } = await run(null, {
      replies: [throttled(60)],
      env: { RETRY_COUNT: "0" },
    });

    assert.equal(code, 1);
    assert.deepEqual(waits, []);
    assert.ok(
      out
        .split("\n")
        .includes(throttleErrorLine(0, 0, "With retry_count set to 0 the action does not retry")),
      out,
    );
    assert.doesNotMatch(out, /Failed/);
  });

  test("says that retry_count 0 allows no retry when it stops on a short 429", async () => {
    const { code, out, attempts, waits } = await run(null, {
      replies: [throttled(2)],
      env: { RETRY_COUNT: "0" },
    });

    assert.equal(attempts, 1, out);
    assert.equal(code, 1, out);
    assert.deepEqual(waits, []);
    assert.ok(
      out
        .split("\n")
        .includes(throttleErrorLine(0, 0, "With retry_count set to 0 the action does not retry")),
      out,
    );
    assert.doesNotMatch(out, /longer than the action can wait/);
  });

  test("prints the waited seconds when the budget runs out on a 429 after a throttled wait", async () => {
    const { code, out, waits } = await run(null, {
      replies: [throttled(60)],
      env: { RETRY_COUNT: "1" },
    });

    assert.equal(code, 1, out);
    assert.equal(waits.length, 1);
    assert.ok(waits[0] >= 60 && waits[0] < 120, `wait ${waits[0]}`);
    assert.ok(out.split("\n").includes(throttleErrorLine(sum(waits), sum(waits))), out);
  });

  test("prints the not-ready error when the budget runs out on a 429 after not-ready answers", async () => {
    const { code, out, attempts, waits } = await run(null, {
      replies: [...Array(4).fill(notReady()), throttled(60)],
      env: { RETRY_COUNT: "5" },
    });

    assert.equal(code, 1);
    assert.equal(attempts, 6);
    assert.equal(waits.length, 5);
    assert.deepEqual(waits.slice(0, 4), [2, 4, 8, 15]);
    assert.ok(waits[4] >= 60 && waits[4] < 120, `wait ${waits[4]}`);
    assert.match(out, /^::error::Failed: Missing git properties/m);
    assert.doesNotMatch(out, THROTTLE_ERROR);
  });

  test("waits on a 429 inside the budget after the retries are used up", async () => {
    const { code, out, attempts, waits } = await run(null, {
      replies: [...Array(10).fill(notReady()), throttled(60), reply(200, commit())],
      env: { RETRY_COUNT: "10" },
    });

    assert.equal(code, 0, out);
    assert.equal(attempts, 12);
    assert.equal(waits.length, 11);
    assert.ok(waits[10] >= 60 && waits[10] < 120, `wait ${waits[10]}`);
  });

  test("does not wait on a 429 that does not fit the budget after the retries are used up", async () => {
    const { code, out, attempts, waits } = await run(null, {
      replies: [...Array(6).fill(notReady()), throttled(60)],
      env: { RETRY_COUNT: "6" },
    });

    assert.equal(code, 1);
    assert.equal(attempts, 7);
    assert.deepEqual(waits, [2, 4, 8, 15, 15, 15]);
    assert.match(out, /^::error::Failed: Missing git properties/m);
    assert.doesNotMatch(out, THROTTLE_ERROR);
  });

  test("follows each rule in a mixed run", async () => {
    const { code, waits } = await run(null, {
      replies: [notReady(), throttled(5), notReady(), reply(200, commit())],
      env: { RETRY_COUNT: "10" },
    });

    assert.equal(code, 0);
    assert.equal(waits.length, 3);
    assert.equal(waits[0], 2);
    assert.ok(waits[1] >= 5 && waits[1] < 10, `wait ${waits[1]}`);
    assert.equal(waits[2], 8);
  });
});

describe("comment step after main.sh", () => {
  let github;

  before(async () => {
    github = await startGithubMock();
  });

  after(() => github?.close());

  const kinds = () => github.calls.map(([kind]) => kind);

  /** Mirrors the environment that action.yml gives the upsert step when main.sh fails. */
  async function upsertComment(outputs) {
    github.reset({ pages: [[]] });
    return runScript(join(ROOT, "pr-comment.sh"), {
      PATH: process.env.PATH,
      HOME: process.env.HOME ?? "/tmp",
      MODE: "upsert",
      GITHUB_TOKEN: "test-token",
      PR_NUMBER: "42",
      ENABLE_A11Y_THRESHOLD: "false",
      ISSUE_COUNT: outputs.issue_count ?? "",
      ISSUES_OVER_A11Y_THRESHOLD: outputs.issues_over_a11y_threshold ?? "",
      AXE_URL: outputs.axe_url ?? "",
      GITHUB_API_URL: github.base,
      GITHUB_GRAPHQL_URL: `${github.base}/graphql`,
      GITHUB_REPOSITORY: "dequelabs/axe-devhub-action",
    });
  }

  test("posts no comment after a throttled run", async () => {
    const main = await run(null, { replies: [throttled(60)], env: { RETRY_COUNT: "10" } });
    assert.equal(main.code, 1, main.out);

    const { code, out } = await upsertComment(main.outputs);

    assert.equal(code, 0, out);
    assert.deepEqual(
      kinds().filter((kind) => kind === "create" || kind === "update"),
      [],
    );
  });

  test("posts a comment after a run that found violations", async () => {
    const main = await run(commit({ last_run_violation_count: 3 }), {
      env: { RETRY_COUNT: "10" },
    });
    assert.equal(main.code, 1, main.out);

    const { code, out } = await upsertComment(main.outputs);

    assert.equal(code, 0, out);
    assert.deepEqual(kinds(), ["list_comments", "create", "create_path"]);
  });

  test("posts a comment after a run that was throttled and then got results", async () => {
    const main = await run(null, {
      replies: [throttled(60), reply(200, commit({ last_run_violation_count: 3 }))],
      env: { RETRY_COUNT: "10" },
    });
    assert.equal(main.code, 1, main.out);

    const { code, out } = await upsertComment(main.outputs);

    assert.equal(code, 0, out);
    const created = github.calls.filter(([kind]) => kind === "create");
    assert.equal(created.length, 1, out);
    assert.match(created[0][1], /\*\*3\*\*/);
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

  test("keeps a 200 body that starts a workflow command inside the error line", async () => {
    const { code, out } = await run(null, {
      replies: [reply(200, "oops\n::warning::injected")],
    });

    assert.equal(code, 1, out);
    assert.match(out, /^::error::The server response is not a valid JSON object\. Response: oops ::warning::injected$/m);
    assertNoInjectedWarning(out);
  });
});
