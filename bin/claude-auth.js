#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const { spawnSync } = require("node:child_process");

const APP_DIR = process.env.CLAUDE_AUTH_HOME || path.join(os.homedir(), ".claude-auth");
const ACCOUNTS_PATH = path.join(APP_DIR, "accounts.json");
const USAGE_CACHE_PATH = path.join(APP_DIR, "usage-cache.json");
const STATUSLINE_SCRIPT_PATH = path.join(APP_DIR, "statusline-cache.js");
const STATUSLINE_CONFIG_PATH = path.join(APP_DIR, "statusline-config.json");
const CLAUDE_SETTINGS_PATH =
  process.env.CLAUDE_SETTINGS_PATH || path.join(os.homedir(), ".claude", "settings.json");

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

async function main() {
  const [command, ...args] = process.argv.slice(2);

  try {
    switch (command) {
      case undefined:
      case "-h":
      case "--help":
      case "help":
        printHelp();
        break;
      case "login":
        await loginCommand(args);
        break;
      case "switch":
        await switchCommand(args);
        break;
      case "list":
        listCommand();
        break;
      case "current":
        currentCommand();
        break;
      case "remove":
      case "rm":
        removeCommand(args);
        break;
      case "install-statusline":
        installStatusLineCommand();
        break;
      default:
        throw new Error(`Unknown command: ${command}\nRun "claude-auth --help" for usage.`);
    }
  } catch (error) {
    printError(error.message || String(error));
    process.exitCode = 1;
  }
}

function printHelp() {
  process.stdout.write(`claude-auth

Usage:
  claude-auth login <name> [--token <token>]
  claude-auth switch [name]
  claude-auth list
  claude-auth current
  claude-auth remove <name>
  claude-auth install-statusline

Switch with:
  eval "$(claude-auth switch)"

Storage:
  accounts:    ${ACCOUNTS_PATH}
  usage cache: ${USAGE_CACHE_PATH}
`);
}

async function loginCommand(args) {
  const { values, flags } = parseArgs(args);
  const name = values[0];
  if (!name) {
    throw new Error("Usage: claude-auth login <name>");
  }
  validateProfileName(name);

  let token = flags.token || flags.t;
  if (!token) {
    printErr("Create a Claude Code OAuth token with:");
    printErr("  claude setup-token");
    printErr("");

    if (process.env.CLAUDE_AUTH_SKIP_SETUP_TOKEN !== "1") {
      const shouldRun = await promptFromStdin('Run "claude setup-token" now? [Y/n]: ');
      if (shouldRun.trim() === "" || /^y(es)?$/i.test(shouldRun.trim())) {
        const result = spawnSync("claude", ["setup-token"], { stdio: "inherit" });
        if (result.error) {
          printErr(`warning: could not run "claude setup-token": ${result.error.message}`);
        } else if (result.status !== 0) {
          printErr(`warning: "claude setup-token" exited with code ${result.status}`);
        }
      }
      printErr("");
    }

    token = await promptFromStdin("Paste CLAUDE_CODE_OAUTH_TOKEN: ");
  }

  token = String(token).trim();
  if (!token) {
    throw new Error("Token cannot be empty.");
  }

  const store = loadAccountsStore();
  const now = new Date().toISOString();
  const previous = store.accounts[name];
  store.accounts[name] = {
    token,
    createdAt: previous?.createdAt || now,
    updatedAt: now,
  };
  store.current = name;
  saveAccountsStore(store);

  printErr(`saved profile "${name}"`);
  printErr('switch with: eval "$(claude-auth switch)"');
}

async function switchCommand(args) {
  const { values } = parseArgs(args);
  const store = loadAccountsStore();
  const names = Object.keys(store.accounts);

  if (names.length === 0) {
    throw new Error('No profiles found. Add one with "claude-auth login <name>".');
  }

  const usage = loadUsageCacheForDisplay();
  if (usage.warning) {
    printErr(`warning: ${usage.warning}`);
  }
  const name = values[0] || (await promptForProfile(store, names, usage.cache));
  validateProfileName(name);

  if (!store.accounts[name]) {
    throw new Error(`Profile not found: ${name}`);
  }

  store.current = name;
  saveAccountsStore(store);

  const account = store.accounts[name];
  process.stdout.write(`export CLAUDE_CODE_OAUTH_TOKEN=${shellQuote(account.token)}\n`);
  process.stdout.write(`export CLAUDE_AUTH_PROFILE=${shellQuote(name)}\n`);

  const summary = formatUsageSummary(usage.cache, name);
  printErr(`switched to ${name}${summary ? ` | ${summary}` : ""}`);
}

function listCommand() {
  const store = loadAccountsStore();
  const names = Object.keys(store.accounts);
  if (names.length === 0) {
    printErr('No profiles found. Add one with "claude-auth login <name>".');
    return;
  }

  const usage = loadUsageCacheForDisplay();
  if (usage.warning) {
    printErr(`warning: ${usage.warning}`);
  }

  const activeName = getActiveProfile(store);
  const rows = names.map((name) => buildListRow(name, name === activeName, usage.cache));
  printTable(
    [
      ["", "NAME", "5H LEFT", "5H RESET", "WEEK LEFT", "WEEK RESET", "CACHE UPDATED"],
      ...rows,
    ],
    process.stdout,
  );
}

function currentCommand() {
  const store = loadAccountsStore();
  const envProfile = process.env.CLAUDE_AUTH_PROFILE;

  if (envProfile) {
    process.stdout.write(`${envProfile} (from CLAUDE_AUTH_PROFILE)\n`);
    return;
  }

  if (store.current) {
    process.stdout.write(`${store.current} (last switched)\n`);
    return;
  }

  process.stdout.write("none\n");
}

function removeCommand(args) {
  const { values } = parseArgs(args);
  const name = values[0];
  if (!name) {
    throw new Error("Usage: claude-auth remove <name>");
  }
  validateProfileName(name);

  const store = loadAccountsStore();
  if (!store.accounts[name]) {
    throw new Error(`Profile not found: ${name}`);
  }

  delete store.accounts[name];
  if (store.current === name) {
    store.current = null;
  }
  saveAccountsStore(store);
  printErr(`removed profile "${name}"`);
}

function installStatusLineCommand() {
  ensureAppDir();
  writeStatusLineScript();

  const settingsPath = CLAUDE_SETTINGS_PATH;
  const settingsDir = path.dirname(settingsPath);
  fs.mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
  bestEffortChmod(settingsDir, 0o700);

  let settings = {};
  let originalSettingsText = null;
  if (fs.existsSync(settingsPath)) {
    originalSettingsText = fs.readFileSync(settingsPath, "utf8");
    try {
      settings = JSON.parse(originalSettingsText);
    } catch (error) {
      throw new Error(`Cannot parse ${settingsPath}: ${error.message}`);
    }
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
      throw new Error(`${settingsPath} must contain a JSON object.`);
    }
  }

  const existingConfig = readJsonIfExists(STATUSLINE_CONFIG_PATH, null);
  const previousStatusLine = pickPreviousStatusLine(settings.statusLine, existingConfig);
  const config = {
    version: 1,
    installedAt: new Date().toISOString(),
    previousStatusLine,
  };
  writeJsonFile(STATUSLINE_CONFIG_PATH, config, 0o600);

  if (originalSettingsText !== null) {
    const backupPath = `${settingsPath}.claude-auth-backup-${timestampForFile()}`;
    fs.copyFileSync(settingsPath, backupPath);
    bestEffortChmod(backupPath, 0o600);
    printErr(`backup written: ${backupPath}`);
  }

  settings.statusLine = {
    type: "command",
    command: `${shellQuote(process.execPath)} ${shellQuote(STATUSLINE_SCRIPT_PATH)}`,
  };

  writeJsonFile(settingsPath, settings, 0o600);
  printErr(`statusLine cache installed: ${STATUSLINE_SCRIPT_PATH}`);
  printErr(`settings updated: ${settingsPath}`);
}

function pickPreviousStatusLine(statusLine, existingConfig) {
  if (existingConfig?.previousStatusLine) {
    return existingConfig.previousStatusLine;
  }

  if (!statusLine || typeof statusLine !== "object") {
    return null;
  }

  const command = typeof statusLine.command === "string" ? statusLine.command : "";
  if (command.includes(STATUSLINE_SCRIPT_PATH)) {
    return null;
  }

  return statusLine;
}

function writeStatusLineScript() {
  fs.writeFileSync(STATUSLINE_SCRIPT_PATH, STATUSLINE_SCRIPT, { mode: 0o755 });
  bestEffortChmod(STATUSLINE_SCRIPT_PATH, 0o755);
}

async function promptForProfile(store, names, usageCache) {
  const activeName = getActiveProfile(store);
  const rows = names.map((name, index) => {
    const marker = name === activeName ? "*" : " ";
    const usage = formatUsageForMenu(usageCache, name);
    return `${String(index + 1).padStart(2, " ")}. ${marker} ${name.padEnd(maxNameLength(names), " ")}  ${usage}`;
  });

  printErr("Select Claude account:");
  printErr("");
  for (const row of rows) {
    printErr(row);
  }
  printErr("");

  const answer = await promptFromTty(`Choose [1-${names.length}]: `);
  const selected = Number.parseInt(answer.trim(), 10);
  if (!Number.isInteger(selected) || selected < 1 || selected > names.length) {
    throw new Error(`Invalid choice: ${answer.trim() || "(empty)"}`);
  }

  return names[selected - 1];
}

function buildListRow(name, active, usageCache) {
  const formatted = getFormattedUsage(usageCache, name);
  return [
    active ? "*" : "",
    name,
    formatted.fiveHour.left,
    formatted.fiveHour.reset,
    formatted.sevenDay.left,
    formatted.sevenDay.reset,
    formatted.updatedAt,
  ];
}

function formatUsageForMenu(usageCache, name) {
  const formatted = getFormattedUsage(usageCache, name);
  return `5h left ${formatted.fiveHour.left} resets ${formatted.fiveHour.reset}  week left ${formatted.sevenDay.left} resets ${formatted.sevenDay.reset}`;
}

function formatUsageSummary(usageCache, name) {
  const formatted = getFormattedUsage(usageCache, name);
  return `5h left ${formatted.fiveHour.left} | week left ${formatted.sevenDay.left}`;
}

function getFormattedUsage(usageCache, name) {
  const entry = getUsageEntry(usageCache, name);
  const rateLimits = extractRateLimits(entry);

  return {
    fiveHour: formatWindow(getRateLimitWindow(rateLimits, "five_hour")),
    sevenDay: formatWindow(getRateLimitWindow(rateLimits, "seven_day")),
    updatedAt: formatDate(entry?.updatedAt || entry?.updated_at || entry?.cachedAt || entry?.cached_at),
  };
}

function formatWindow(window) {
  if (!window) {
    return { left: "unknown", reset: "unknown" };
  }

  const used = parsePercentage(window.used_percentage ?? window.usedPercentage ?? window.used);
  const reset = window.reset_at ?? window.resetAt ?? window.resets_at ?? window.resetsAt ?? window.reset;
  return {
    left: used === null ? "unknown" : `${Math.max(0, Math.min(100, Math.round(100 - used)))}%`,
    reset: formatDate(reset),
  };
}

function getRateLimitWindow(rateLimits, name) {
  if (!rateLimits || typeof rateLimits !== "object") {
    return null;
  }

  if (name === "five_hour") {
    return rateLimits.five_hour || rateLimits.fiveHour || rateLimits["5h"] || rateLimits.fiveHourLimit || null;
  }

  return rateLimits.seven_day || rateLimits.sevenDay || rateLimits.week || rateLimits.weekly || null;
}

function extractRateLimits(entry) {
  if (!entry || typeof entry !== "object") {
    return null;
  }
  return entry.rate_limits || entry.rateLimits || entry.limits || entry;
}

function getUsageEntry(cache, name) {
  if (!cache || typeof cache !== "object") {
    return null;
  }
  return cache.profiles?.[name] || cache.accounts?.[name] || cache[name] || null;
}

function loadUsageCacheForDisplay() {
  if (!fs.existsSync(USAGE_CACHE_PATH)) {
    return { cache: {}, warning: null };
  }

  try {
    return { cache: readJsonFile(USAGE_CACHE_PATH), warning: null };
  } catch (error) {
    return {
      cache: {},
      warning: `cannot read usage cache at ${USAGE_CACHE_PATH}; showing unknown usage (${error.message})`,
    };
  }
}

function loadAccountsStore() {
  if (!fs.existsSync(ACCOUNTS_PATH)) {
    return { current: null, accounts: {} };
  }

  const store = readJsonFile(ACCOUNTS_PATH);
  if (!store || typeof store !== "object" || Array.isArray(store)) {
    throw new Error(`${ACCOUNTS_PATH} must contain a JSON object.`);
  }
  if (!store.accounts || typeof store.accounts !== "object" || Array.isArray(store.accounts)) {
    throw new Error(`${ACCOUNTS_PATH} must contain an "accounts" object.`);
  }

  return {
    current: typeof store.current === "string" ? store.current : null,
    accounts: store.accounts,
  };
}

function saveAccountsStore(store) {
  ensureAppDir();
  writeJsonFile(ACCOUNTS_PATH, store, 0o600);
}

function ensureAppDir() {
  fs.mkdirSync(APP_DIR, { recursive: true, mode: 0o700 });
  bestEffortChmod(APP_DIR, 0o700);
}

function readJsonIfExists(filePath, fallback) {
  if (!fs.existsSync(filePath)) {
    return fallback;
  }
  try {
    return readJsonFile(filePath);
  } catch {
    return fallback;
  }
}

function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function writeJsonFile(filePath, value, mode) {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true, mode: directory === APP_DIR ? 0o700 : undefined });
  if (directory === APP_DIR) {
    bestEffortChmod(directory, 0o700);
  }

  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, { mode });
  bestEffortChmod(tempPath, mode);
  fs.renameSync(tempPath, filePath);
  bestEffortChmod(filePath, mode);
}

function bestEffortChmod(filePath, mode) {
  try {
    fs.chmodSync(filePath, mode);
  } catch {
    // Some filesystems ignore chmod. The file write still succeeds.
  }
}

function parseArgs(args) {
  const values = [];
  const flags = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg.startsWith("--")) {
      const [rawKey, inlineValue] = arg.slice(2).split("=", 2);
      const key = rawKey.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
      if (inlineValue !== undefined) {
        flags[key] = inlineValue;
      } else if (args[index + 1] && !args[index + 1].startsWith("-")) {
        flags[key] = args[index + 1];
        index += 1;
      } else {
        flags[key] = true;
      }
    } else if (arg.startsWith("-") && arg.length === 2) {
      const key = arg.slice(1);
      if (args[index + 1] && !args[index + 1].startsWith("-")) {
        flags[key] = args[index + 1];
        index += 1;
      } else {
        flags[key] = true;
      }
    } else {
      values.push(arg);
    }
  }
  return { values, flags };
}

function validateProfileName(name) {
  if (!/^[A-Za-z0-9._-]+$/.test(name)) {
    throw new Error("Profile names may only contain letters, numbers, dots, underscores, and hyphens.");
  }
}

function getActiveProfile(store) {
  return process.env.CLAUDE_AUTH_PROFILE || store.current || null;
}

function printTable(rows, stream) {
  const widths = [];
  for (const row of rows) {
    row.forEach((cell, index) => {
      widths[index] = Math.max(widths[index] || 0, String(cell).length);
    });
  }

  for (const row of rows) {
    const line = row
      .map((cell, index) => {
        const text = String(cell);
        return index === row.length - 1 ? text : text.padEnd(widths[index], " ");
      })
      .join("  ")
      .trimEnd();
    stream.write(`${line}\n`);
  }
}

function maxNameLength(names) {
  return names.reduce((max, name) => Math.max(max, name.length), 0);
}

function parsePercentage(value) {
  if (value === undefined || value === null || value === "") {
    return null;
  }

  const parsed = Number.parseFloat(String(value).replace("%", ""));
  return Number.isFinite(parsed) ? parsed : null;
}

function formatDate(value) {
  if (value === undefined || value === null || value === "") {
    return "unknown";
  }

  let date;
  if (typeof value === "number") {
    date = new Date(value < 10000000000 ? value * 1000 : value);
  } else {
    date = new Date(value);
  }

  if (Number.isNaN(date.getTime())) {
    return String(value);
  }

  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const hhmm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  if (sameDay) {
    return hhmm;
  }
  return `${MONTHS[date.getMonth()]} ${pad2(date.getDate())} ${hhmm}`;
}

function timestampForFile() {
  const date = new Date();
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}-${pad2(date.getHours())}${pad2(
    date.getMinutes(),
  )}${pad2(date.getSeconds())}`;
}

function pad2(value) {
  return String(value).padStart(2, "0");
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function promptFromStdin(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

function promptFromTty(question) {
  let fd;
  try {
    fd = fs.openSync("/dev/tty", "r");
  } catch {
    throw new Error("Interactive switch requires a TTY. Use claude-auth switch <name> in non-interactive shells.");
  }

  const input = fs.createReadStream(null, { fd, autoClose: true });
  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({ input, output: process.stderr });
    rl.on("error", reject);
    rl.question(question, (answer) => {
      rl.close();
      input.destroy();
      resolve(answer);
    });
  });
}

function printErr(message) {
  process.stderr.write(`${message}\n`);
}

function printError(message) {
  printErr(`claude-auth: ${message}`);
}

const STATUSLINE_SCRIPT = `#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const APP_DIR = process.env.CLAUDE_AUTH_HOME || path.join(os.homedir(), ".claude-auth");
const CACHE_PATH = path.join(APP_DIR, "usage-cache.json");
const CONFIG_PATH = path.join(APP_DIR, "statusline-config.json");
const MONTHS = ${JSON.stringify(MONTHS)};

if (process.stdin.isTTY) {
  run("");
} else {
  let inputText = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    inputText += chunk;
  });
  process.stdin.on("end", () => {
    run(inputText);
  });
}

function run(rawInput) {
  const profile = process.env.CLAUDE_AUTH_PROFILE;
  const parsed = parseJson(rawInput);
  const rateLimits = extractRateLimits(parsed);

  if (profile && rateLimits) {
    updateCache(profile, rateLimits);
  }

  if (runPreviousStatusLine(rawInput)) {
    return;
  }

  if (profile) {
    const five = formatWindow(getWindow(rateLimits, "five_hour"));
    const week = formatWindow(getWindow(rateLimits, "seven_day"));
    process.stdout.write(profile + " | 5h left " + five.left + " | week left " + week.left + "\\n");
  }
}

function updateCache(profile, rateLimits) {
  fs.mkdirSync(APP_DIR, { recursive: true, mode: 0o700 });
  bestEffortChmod(APP_DIR, 0o700);
  const cache = readJson(CACHE_PATH, { version: 1, profiles: {} });
  if (!cache.profiles || typeof cache.profiles !== "object" || Array.isArray(cache.profiles)) {
    cache.profiles = {};
  }
  cache.version = 1;
  cache.profiles[profile] = {
    rate_limits: rateLimits,
    updatedAt: new Date().toISOString(),
  };
  writeJson(CACHE_PATH, cache, 0o600);
}

function runPreviousStatusLine(rawInput) {
  if (process.env.CLAUDE_AUTH_STATUSLINE_WRAPPED === "1") {
    return false;
  }

  const config = readJson(CONFIG_PATH, null);
  const previous = config && config.previousStatusLine;
  const command = previous && typeof previous.command === "string" ? previous.command : null;
  if (!command) {
    return false;
  }

  const result = spawnSync(command, {
    input: rawInput,
    shell: true,
    encoding: "utf8",
    env: { ...process.env, CLAUDE_AUTH_STATUSLINE_WRAPPED: "1" },
    timeout: 5000,
  });

  if (result.error) {
    return false;
  }
  if (result.stderr) {
    process.stderr.write(result.stderr);
  }
  if (result.stdout) {
    process.stdout.write(result.stdout);
    return true;
  }
  return result.status === 0;
}

function parseJson(rawInput) {
  if (!rawInput || !rawInput.trim()) {
    return null;
  }
  try {
    return JSON.parse(rawInput);
  } catch {
    return null;
  }
}

function extractRateLimits(input) {
  if (!input || typeof input !== "object") {
    return null;
  }
  return (
    input.rate_limits ||
    input.rateLimits ||
    input.session?.rate_limits ||
    input.session?.rateLimits ||
    input.status?.rate_limits ||
    input.status?.rateLimits ||
    input.message?.rate_limits ||
    input.message?.rateLimits ||
    null
  );
}

function getWindow(rateLimits, name) {
  if (!rateLimits || typeof rateLimits !== "object") {
    return null;
  }
  if (name === "five_hour") {
    return rateLimits.five_hour || rateLimits.fiveHour || rateLimits["5h"] || null;
  }
  return rateLimits.seven_day || rateLimits.sevenDay || rateLimits.week || rateLimits.weekly || null;
}

function formatWindow(window) {
  if (!window) {
    return { left: "unknown", reset: "unknown" };
  }
  const used = parsePercentage(window.used_percentage ?? window.usedPercentage ?? window.used);
  return {
    left: used === null ? "unknown" : String(Math.max(0, Math.min(100, Math.round(100 - used)))) + "%",
    reset: formatDate(window.reset_at ?? window.resetAt ?? window.resets_at ?? window.resetsAt ?? window.reset),
  };
}

function parsePercentage(value) {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  const parsed = Number.parseFloat(String(value).replace("%", ""));
  return Number.isFinite(parsed) ? parsed : null;
}

function formatDate(value) {
  if (value === undefined || value === null || value === "") {
    return "unknown";
  }
  const date = typeof value === "number" ? new Date(value < 10000000000 ? value * 1000 : value) : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return String(value);
  }
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const hhmm = pad2(date.getHours()) + ":" + pad2(date.getMinutes());
  if (sameDay) {
    return hhmm;
  }
  return MONTHS[date.getMonth()] + " " + pad2(date.getDate()) + " " + hhmm;
}

function readJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(filePath, value, mode) {
  const tempPath = filePath + "." + process.pid + "." + Date.now() + ".tmp";
  fs.writeFileSync(tempPath, JSON.stringify(value, null, 2) + "\\n", { mode });
  bestEffortChmod(tempPath, mode);
  fs.renameSync(tempPath, filePath);
  bestEffortChmod(filePath, mode);
}

function bestEffortChmod(filePath, mode) {
  try {
    fs.chmodSync(filePath, mode);
  } catch {
  }
}

function pad2(value) {
  return String(value).padStart(2, "0");
}
`;

main();
