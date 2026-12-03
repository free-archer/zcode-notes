// Общие помощники тестов: запуск собранного сервера по stdio через
// официальный клиент SDK.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";

export const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const PLUGIN_DIR = path.resolve(SERVER_DIR, "..");
export const BUNDLE = path.join(SERVER_DIR, "server.bundle.mjs");
export const UI_DIR = path.join(PLUGIN_DIR, "ui");

export function tempDir(prefix = "zcode-notes-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function manifest() {
  return JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, ".zcode-plugin", "plugin.json"), "utf8"));
}

// Сервер запускается из постороннего каталога: панель и хранилище должны
// находиться относительно бандла, а не от текущего каталога.
export async function startServer(dataDir) {
  const cwd = tempDir("zcode-notes-cwd-");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BUNDLE],
    cwd,
    env: { ...getDefaultEnvironment(), ZCODE_PLUGIN_DATA: dataDir },
    stderr: "pipe",
  });
  const client = new Client({ name: "zcode-notes-test", version: "0.1.0" });
  const stderr = [];
  transport.stderr.on("data", (chunk) => stderr.push(String(chunk)));
  await client.connect(transport);
  return {
    client,
    cwd,
    stderr: () => stderr.join(""),
    async stop() {
      await client.close();
    },
  };
}

export async function listNotes(client) {
  const result = await client.callTool({ name: "notes_list", arguments: {} });
  return result.structuredContent.notes;
}

export function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

// Прямой запуск бандла без клиента — для проверки, что процесс стартует
// и падает с внятной ошибкой, а не молчит.
export function runBundle({ args = [], input = "", timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BUNDLE, ...args], { stdio: ["pipe", "pipe", "pipe"] });
    const stdout = [];
    const stderr = [];
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`server did not exit in ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => stdout.push(String(chunk)));
    child.stderr.on("data", (chunk) => stderr.push(String(chunk)));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout: stdout.join(""), stderr: stderr.join("") });
    });
    child.stdin.end(input);
  });
}
