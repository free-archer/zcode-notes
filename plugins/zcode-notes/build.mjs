#!/usr/bin/env node
// Собирает оба артефакта плагина:
//   server/server.bundle.mjs — MCP-сервер одним файлом для Node;
//   ui/panel.html            — панель одним файлом: песочница ZCode грузит
//                              текст ресурса, относительные import/src не работают.
//
// Версия берётся из .zcode-plugin/plugin.json и подставляется в оба бандла,
// чтобы не править её в нескольких местах.
//
// Зависимости сборки лежат в server/node_modules (devDependencies):
//   cd server && npm install

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, "server");
const UI = path.join(ROOT, "ui");
const PLACEHOLDER = "<!--PANEL_SCRIPT-->";

const require = createRequire(path.join(SERVER, "package.json"));
let esbuild;
try {
  esbuild = require("esbuild");
} catch {
  console.error("Нет esbuild. Установите dev-зависимости: cd server && npm install");
  process.exit(1);
}

const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, ".zcode-plugin", "plugin.json"), "utf8"));
const define = {
  __PLUGIN_VERSION__: JSON.stringify(version),
  "process.env.NODE_ENV": '"production"',
};
const logLevel = "warning";

// --- сервер ---

await esbuild.build({
  entryPoints: [path.join(SERVER, "main.mjs")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  outfile: path.join(SERVER, "server.bundle.mjs"),
  // Бандл в ESM: зависимостям в CommonJS нужен require.
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  define,
  logLevel,
});

// --- панель ---

const tmp = path.join(os.tmpdir(), `zcode-notes-panel-${process.pid}.js`);
await esbuild.build({
  entryPoints: [path.join(UI, "panel.js")],
  bundle: true,
  minify: true,
  format: "iife",
  target: "es2020",
  outfile: tmp,
  define,
  logLevel,
});

const bundle = fs.readFileSync(tmp, "utf8").replace(/<\/script/gi, "<\\/script");
fs.rmSync(tmp, { force: true });

const template = fs.readFileSync(path.join(UI, "panel.template.html"), "utf8");
if (!template.includes(PLACEHOLDER)) {
  console.error(`В шаблоне нет ${PLACEHOLDER}`);
  process.exit(1);
}

// Функция-заменитель обязательна: в бандле встречаются $& и $', которые
// String.replace иначе трактует как подстановки.
const html = template.replace(PLACEHOLDER, () => `<script>\n${bundle}</script>`);
if (/<script[^>]+src=/.test(html) || /import\s+.*from\s+["']\.\//.test(html)) {
  console.error("В собранной панели остались внешние ссылки — песочница их не загрузит.");
  process.exit(1);
}

fs.writeFileSync(path.join(UI, "panel.html"), html, "utf8");

const size = (file) => `${(fs.statSync(file).size / 1024).toFixed(0)} КБ`;
console.log(`zcode-notes ${version}`);
console.log(`  server/server.bundle.mjs  ${size(path.join(SERVER, "server.bundle.mjs"))}`);
console.log(`  ui/panel.html             ${size(path.join(UI, "panel.html"))}`);
