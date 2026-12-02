/**
 * Browser launch tests against the real launcher in server/web-auth-security.js
 * (shared by server/index.js and local-mcp/src/index.ts).
 *
 * Contract:
 *   - no platform branch runs through a shell; the URL is exactly one argv
 *     element, so no character in it is interpreted as a command
 *   - the element is the normalized `URL.href`, never the raw string
 *   - only http(s) URLs are launched
 *   - `&` inside the URL survives (regression guard for #211, where the
 *     state parameter was dropped on Windows)
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { browserLaunchCommand, openBrowser } from "../server/web-auth-security.js";

const PLATFORMS = ["win32", "darwin", "linux"];
const WIN_ENV = { SystemRoot: "C:\\Windows" };
const AUTHORIZE_URL = "https://worker.example.com/oauth/authorize?request=abc123&x=y";

function launch(plat, url) {
  return browserLaunchCommand(url, plat, WIN_ENV);
}

test("windows launches rundll32 with argv, no shell", () => {
  const { command, args, options } = launch("win32", AUTHORIZE_URL);
  assert.equal(command, "C:\\Windows\\System32\\rundll32.exe");
  assert.deepEqual(args, ["url.dll,FileProtocolHandler", AUTHORIZE_URL]);
  assert.equal(options.shell, undefined);
  assert.equal(options.detached, true);
  assert.equal(options.stdio, "ignore");
});

test("macOS and Linux pass the URL as a single argv element", () => {
  assert.deepEqual(launch("darwin", AUTHORIZE_URL).args, [AUTHORIZE_URL]);
  assert.equal(launch("darwin", AUTHORIZE_URL).command, "open");
  assert.deepEqual(launch("linux", AUTHORIZE_URL).args, [AUTHORIZE_URL]);
  assert.equal(launch("linux", AUTHORIZE_URL).command, "xdg-open");
});

test("no platform uses a shell", () => {
  for (const plat of PLATFORMS) {
    const { options } = launch(plat, AUTHORIZE_URL);
    assert.ok(!("shell" in options) || options.shell === false, plat);
  }
});

test("& and the query parameters after it survive intact (regression for #211)", () => {
  for (const plat of PLATFORMS) {
    const url = launch(plat, AUTHORIZE_URL).args.at(-1);
    assert.equal(new URL(url).searchParams.get("request"), "abc123", plat);
    assert.equal(new URL(url).searchParams.get("x"), "y", plat);
  }
});

test("double quotes never reach the launcher raw", () => {
  const raw = 'https://worker.example.com/oauth/authorize?request=a"b&c="d e"';
  for (const plat of PLATFORMS) {
    const url = launch(plat, raw).args.at(-1);
    assert.ok(!url.includes('"'), `${plat}: ${url}`);
    assert.ok(!url.includes(" "), `${plat}: ${url}`);
    assert.equal(url, new URL(raw).href);
  }
  const inPath = launch("win32", 'https://worker.example.com/a"&calc&"/b').args.at(-1);
  assert.equal(inPath, "https://worker.example.com/a%22&calc&%22/b");
});

test("%VAR% sequences are passed as literal argv text, not expanded", () => {
  const raw = "https://worker.example.com/%PATH%/x?y=%USERPROFILE%";
  const { args, options } = launch("win32", raw);
  assert.equal(args[1], new URL(raw).href);
  assert.ok(args[1].includes("%PATH%"));
  assert.ok(args[1].includes("%USERPROFILE%"));
  assert.equal(options.shell, undefined, "nothing would expand them");
});

test("non-http(s) and malformed URLs are refused", () => {
  for (const bad of [
    "file:///C:/Windows/System32/calc.exe",
    "javascript:alert(1)",
    "ms-settings:",
    "\\\\host\\share\\x.exe",
    "not a url",
    "",
    "https://user:pass@worker.example.com/",
  ]) {
    for (const plat of PLATFORMS) {
      assert.throws(() => launch(plat, bad), /non-http/, `${plat}: ${bad}`);
    }
  }
});

test("openBrowser spawns the computed argv and never a shell", () => {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    return { on() {}, unref() {} };
  };
  const raw = 'https://worker.example.com/x"&whoami&"?q=%TEMP%';
  for (const plat of PLATFORMS) {
    assert.equal(openBrowser(raw, { spawnImpl, plat, env: WIN_ENV, log: () => {} }), true);
  }
  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.ok(!call.options.shell);
    assert.equal(call.args.at(-1), new URL(raw).href);
    assert.ok(!call.command.includes(" "), "command is an executable path, not a command line");
  }
});

test("openBrowser does not spawn for a refused URL and reports instead", () => {
  let spawned = false;
  const lines = [];
  const ok = openBrowser("file:///etc/passwd", {
    spawnImpl: () => { spawned = true; return { on() {}, unref() {} }; },
    plat: "win32",
    env: WIN_ENV,
    log: (line) => lines.push(line),
  });
  assert.equal(ok, false);
  assert.equal(spawned, false);
  assert.equal(lines.length, 1);
});

test("openBrowser treats a spawn failure as non-fatal", () => {
  const lines = [];
  const ok = openBrowser(AUTHORIZE_URL, {
    spawnImpl: () => { throw new Error("ENOENT"); },
    plat: "linux",
    log: (line) => lines.push(line),
  });
  assert.equal(ok, false);
  assert.match(lines[0], /Open this URL manually/);
});
