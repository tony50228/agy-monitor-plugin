import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');

const APP_URI = 'ui://quota-monitor/app.html';
const CACHE_TTL_MS = 10_000;
const MAX_HISTORY_ENTRIES = 500;
const MIN_HISTORY_INTERVAL_MS = 60_000;

function parseArgs(argv) {
  const args = { dataDir: path.join(PLUGIN_ROOT, 'data') };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--data_dir=')) {
      args.dataDir = arg.slice('--data_dir='.length);
    } else if (arg === '--data_dir' && argv[i + 1]) {
      args.dataDir = argv[++i];
    }
  }
  return args;
}

const { dataDir } = parseArgs(process.argv.slice(2));
const HISTORY_FILE = path.join(dataDir, 'history.json');
const SETTINGS_FILE = path.join(dataDir, 'settings.json');
const LAST_SNAPSHOT_FILE = path.join(dataDir, 'last_snapshot.json');
const AGY_TIMEOUT_MS = 45_000;
const DEFAULT_SETTINGS = {
  autoRefreshSeconds: 300, // 5 min default: very lightweight, zero LLM quota
  lowThresholdPct: 20,
  criticalThresholdPct: 10,
};

function resolveAgyBinary() {
  if (process.env.AGY_BIN && fsSync.existsSync(process.env.AGY_BIN)) {
    return process.env.AGY_BIN;
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const winCandidate = path.join(localAppData, 'agy', 'bin', 'agy.exe');
    if (fsSync.existsSync(winCandidate)) {
      return winCandidate;
    }
    return 'agy.exe';
  }
  return 'agy';
}

const AGY_BIN = resolveAgyBinary();

async function ensureDataDir() {
  await fs.mkdir(dataDir, { recursive: true });
}

async function readJsonFile(filePath, fallback) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

async function writeJsonFile(filePath, value) {
  await ensureDataDir();
  const tmp = `${filePath}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value, null, 2), 'utf8');
  await fs.rename(tmp, filePath);
}

async function loadSettings() {
  const saved = await readJsonFile(SETTINGS_FILE, {});
  return { ...DEFAULT_SETTINGS, ...(saved && typeof saved === 'object' ? saved : {}) };
}

async function saveSettings(patch) {
  const current = await loadSettings();
  const next = { ...current };
  if (typeof patch.autoRefreshSeconds === 'number' && Number.isFinite(patch.autoRefreshSeconds)) {
    next.autoRefreshSeconds = Math.max(0, Math.min(3600, Math.round(patch.autoRefreshSeconds)));
  }
  if (typeof patch.lowThresholdPct === 'number' && Number.isFinite(patch.lowThresholdPct)) {
    next.lowThresholdPct = Math.max(5, Math.min(80, Math.round(patch.lowThresholdPct)));
  }
  if (typeof patch.criticalThresholdPct === 'number' && Number.isFinite(patch.criticalThresholdPct)) {
    next.criticalThresholdPct = Math.max(1, Math.min(next.lowThresholdPct, Math.round(patch.criticalThresholdPct)));
  }
  await writeJsonFile(SETTINGS_FILE, next);
  return next;
}

async function loadHistory() {
  const data = await readJsonFile(HISTORY_FILE, []);
  return Array.isArray(data) ? data : [];
}

async function appendHistorySnapshot(groups, fetchedAt) {
  const buckets = {};
  for (const group of groups) {
    for (const b of group.buckets || []) {
      if (b.id && typeof b.remaining_fraction === 'number') {
        buckets[b.id] = Number(b.remaining_fraction.toFixed(6));
      }
    }
  }
  const history = await loadHistory();
  const last = history[history.length - 1];
  const nowMs = Date.parse(fetchedAt);
  const lastMs = last ? Date.parse(last.ts) : 0;
  const changed = !last || JSON.stringify(last.buckets) !== JSON.stringify(buckets);

  if (!last || changed || nowMs - lastMs >= MIN_HISTORY_INTERVAL_MS) {
    history.push({ ts: fetchedAt, buckets });
    const trimmed = history.slice(-MAX_HISTORY_ENTRIES);
    await writeJsonFile(HISTORY_FILE, trimmed);
    return trimmed;
  }
  return history;
}

const AGY_USAGE_SUBCOMMAND_ARGS = ['usage', '--json'];
const AGY_PRINT_USAGE_ARGS = ['-p', '/usage', '--output-format', 'json'];
let preferredAgyArgs = AGY_USAGE_SUBCOMMAND_ARGS;

function isUnsupportedUsageSubcommand(code, detail) {
  if (code !== 2) return false;
  return (
    /unexpected argument\s+["']?usage["']?/i.test(detail) ||
    /unknown (?:command|subcommand)\s+["']?usage["']?/i.test(detail) ||
    /unrecognized subcommand\s+["']?usage["']?/i.test(detail)
  );
}

function runAgyUsageOnce(args = preferredAgyArgs, timeoutMs = AGY_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const child = spawn(AGY_BIN, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`無法執行 agy (${AGY_BIN}): ${err.message}`));
    });

    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`agy usage 執行逾時（超過 ${Math.round(timeoutMs / 1000)} 秒）`));
        return;
      }
      if (code !== 0) {
        const detail = (stderr || stdout).trim().slice(0, 300);
        const err = new Error(
          `agy ${args[0]} 結束代碼 ${code ?? signal}${detail ? `: ${detail}` : ''}`
        );
        if (args === AGY_USAGE_SUBCOMMAND_ARGS && isUnsupportedUsageSubcommand(code, detail)) {
          err.unsupportedUsageSubcommand = true;
        }
        reject(err);
        return;
      }
      try {
        const parsed = JSON.parse(stdout.trim());
        resolve(parsed);
      } catch (parseErr) {
        reject(new Error(`無法解析 agy usage JSON: ${parseErr.message}`));
      }
    });
  });
}

async function runAgyUsage() {
  try {
    return await runAgyUsageOnce(preferredAgyArgs, AGY_TIMEOUT_MS);
  } catch (firstErr) {
    if (
      preferredAgyArgs === AGY_USAGE_SUBCOMMAND_ARGS &&
      firstErr?.unsupportedUsageSubcommand
    ) {
      preferredAgyArgs = AGY_PRINT_USAGE_ARGS;
      try {
        return await runAgyUsageOnce(preferredAgyArgs, AGY_TIMEOUT_MS);
      } catch (fallbackErr) {
        try {
          return await runAgyUsageOnce(preferredAgyArgs, AGY_TIMEOUT_MS);
        } catch {
          throw fallbackErr;
        }
      }
    }
    // One automatic retry for transient CLI/network hiccups
    try {
      return await runAgyUsageOnce(preferredAgyArgs, AGY_TIMEOUT_MS);
    } catch {
      throw firstErr;
    }
  }
}

let cachedSnapshot = null;
let cachedAtMs = 0;
let inFlightPromise = null;

async function fetchQuotaSnapshot({ force = false } = {}) {
  const now = Date.now();
  if (!force && cachedSnapshot && now - cachedAtMs < CACHE_TTL_MS) {
    const [history, settings] = await Promise.all([loadHistory(), loadSettings()]);
    return {
      ...cachedSnapshot,
      fromCache: true,
      history,
      settings,
    };
  }

  if (!inFlightPromise) {
    inFlightPromise = (async () => {
      try {
        const raw = await runAgyUsage();
        const data = raw?.command?.data || {};
        const groups = Array.isArray(data.groups) ? data.groups : [];
        const fetchedAt = new Date().toISOString();
        const history = await appendHistorySnapshot(groups, fetchedAt);
        const settings = await loadSettings();

        const snapshot = {
          status: raw?.status || 'SUCCESS',
          fetchedAt,
          description: data.description || '',
          groups,
          tokenCost: raw?.usage?.total_tokens ?? 0,
          error: null,
        };
        cachedSnapshot = snapshot;
        cachedAtMs = Date.now();
        await writeJsonFile(LAST_SNAPSHOT_FILE, snapshot).catch(() => {});
        return {
          ...snapshot,
          fromCache: false,
          history,
          settings,
        };
      } catch (err) {
        const [history, settings, lastSaved] = await Promise.all([
          loadHistory(),
          loadSettings(),
          cachedSnapshot ? Promise.resolve(cachedSnapshot) : readJsonFile(LAST_SNAPSHOT_FILE, null),
        ]);
        return {
          status: 'ERROR',
          fetchedAt: lastSaved?.fetchedAt || new Date().toISOString(),
          description: lastSaved?.description || '',
          groups: lastSaved?.groups || [],
          tokenCost: 0,
          error: err.message,
          fromCache: false,
          history,
          settings,
        };
      } finally {
        inFlightPromise = null;
      }
    })();
  }

  return inFlightPromise;
}

function summarizeSnapshotText(snap) {
  if (snap.error && (!snap.groups || snap.groups.length === 0)) {
    return `Quota Monitor error: ${snap.error}`;
  }
  const lines = ['Antigravity Quota Snapshot (0 tokens used):'];
  for (const g of snap.groups || []) {
    for (const b of g.buckets || []) {
      const pct = Math.round((b.remaining_fraction ?? 0) * 100);
      lines.push(`- ${g.name} / ${b.name}: ${pct}%`);
    }
  }
  return lines.join('\n');
}

async function readAppHtml() {
  const htmlPath = process.env.QUOTA_MONITOR_APP_HTML || path.join(PLUGIN_ROOT, 'dist', 'app.html');
  return fs.readFile(htmlPath, 'utf8');
}

const server = new Server(
  {
    name: 'quota-monitor',
    version: '1.0.0',
  },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  }
);

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: APP_URI,
      name: 'Quota Monitor Dashboard',
      description: 'Interactive Antigravity quota monitoring dashboard (zero-LLM-token polling)',
      mimeType: 'text/html;profile=mcp-app',
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  if (request.params.uri !== APP_URI) {
    throw new Error(`Unknown resource: ${request.params.uri}`);
  }
  const html = await readAppHtml();
  return {
    contents: [
      {
        uri: APP_URI,
        mimeType: 'text/html;profile=mcp-app',
        text: html,
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  };
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'open_quota_monitor',
      title: '額度監控',
      description:
        'Open the Antigravity Quota Monitor dashboard to inspect remaining 5-hour and weekly model quotas, reset countdowns, and usage trends without consuming LLM tokens.',
      inputSchema: {
        type: 'object',
        properties: {},
      },
      _meta: {
        ui: {
          resourceUri: APP_URI,
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'global', title: '額度監控' },
            { type: 'aux_pane', title: '額度監控' },
          ],
        },
      },
    },
    {
      name: 'get_quota_snapshot',
      title: 'Fetch quota snapshot',
      description: 'App-only tool: fetches current quota usage via local agy usage --json (0 LLM tokens).',
      inputSchema: {
        type: 'object',
        properties: {
          force: { type: 'boolean', description: 'Bypass short 10s cache' },
        },
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    {
      name: 'update_monitor_settings',
      title: 'Update monitor settings',
      description: 'App-only tool: persists refresh interval and warning thresholds.',
      inputSchema: {
        type: 'object',
        properties: {
          autoRefreshSeconds: { type: 'number' },
          lowThresholdPct: { type: 'number' },
          criticalThresholdPct: { type: 'number' },
        },
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    {
      name: 'clear_quota_history',
      title: 'Clear quota history',
      description: 'App-only tool: clears locally recorded quota history.',
      inputSchema: {
        type: 'object',
        properties: {},
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;

  if (name === 'open_quota_monitor') {
    const snap = await fetchQuotaSnapshot({ force: false });
    return {
      content: [{ type: 'text', text: summarizeSnapshotText(snap) }],
      structuredContent: snap,
    };
  }

  if (name === 'get_quota_snapshot') {
    const snap = await fetchQuotaSnapshot({ force: Boolean(args.force) });
    return {
      content: [{ type: 'text', text: summarizeSnapshotText(snap) }],
      structuredContent: snap,
    };
  }

  if (name === 'update_monitor_settings') {
    const settings = await saveSettings(args);
    return {
      content: [{ type: 'text', text: 'Settings updated.' }],
      structuredContent: { settings },
    };
  }

  if (name === 'clear_quota_history') {
    await writeJsonFile(HISTORY_FILE, []);
    return {
      content: [{ type: 'text', text: 'History cleared.' }],
      structuredContent: { history: [] },
    };
  }

  throw new Error(`Unknown tool: ${name}`);
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('[quota-monitor] fatal error:', err);
  process.exit(1);
});
