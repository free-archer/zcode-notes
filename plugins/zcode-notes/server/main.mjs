#!/usr/bin/env node
// MCP-сервер плагина zcode-notes (ZCode).
//
// Отдаёт панель «Заметки» ресурсом ui://zcode-notes/panel.html и держит
// заметки в одном JSON-файле (store.mjs). Инструменты notes_* вызывают
// и панель, и модель: панель — чтобы хранить заметки и помечать добавленные
// в чат, модель — по просьбе «покажи/добавь/удали заметку».

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { MAX_TEXT_LENGTH, StoreError, createStore, storePath } from "./store.mjs";

// Версию подставляет сборка (build.mjs) из .zcode-plugin/plugin.json;
// при запуске без сборки — «dev».
const VERSION = typeof __PLUGIN_VERSION__ !== "undefined" ? __PLUGIN_VERSION__ : "dev";
const PANEL_URI = "ui://zcode-notes/panel.html";
const MIME_HTML = "text/html;profile=mcp-app";
// Суммарный объём текстов, который уходит модели целиком; свыше — превью.
const LIST_TEXT_BUDGET = 60_000;
const PREVIEW_LENGTH = 300;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(HERE, "../ui");
const store = createStore(storePath());

const server = new McpServer(
  { name: "zcode-notes", version: VERSION },
  { capabilities: { tools: {}, resources: {} } },
);

// --- общие помощники ---

function ok(summary, structured) {
  return { content: [{ type: "text", text: summary }], structuredContent: structured };
}

function fail(error, extra = {}) {
  const code = typeof error?.code === "string" ? error.code : "ERROR";
  const message = error?.message ?? String(error);
  return {
    isError: true,
    content: [{ type: "text", text: `${code}: ${message}` }],
    structuredContent: { error: { code, message, ...extra } },
  };
}

function wrap(handler) {
  return async (args) => {
    try {
      return await handler(args ?? {});
    } catch (error) {
      if (!(error instanceof StoreError)) {
        process.stderr.write(`zcode-notes server: ${error?.stack ?? error}\n`);
      }
      return fail(error);
    }
  };
}

function plural(count, [one, few, many]) {
  const tens = count % 100;
  if (tens >= 11 && tens <= 14) return many;
  const ones = count % 10;
  if (ones === 1) return one;
  if (ones >= 2 && ones <= 4) return few;
  return many;
}

function preview(text) {
  const line = text.split("\n")[0];
  return line.length > PREVIEW_LENGTH ? `${line.slice(0, PREVIEW_LENGTH)}…` : `${line}…`;
}

function indent(text) {
  return text.split("\n").map((line) => `    ${line}`).join("\n");
}

function noteLine(index, note, fullText) {
  const sent = note.sentAt ? `, добавлено в чат ${note.sentAt}` : "";
  const body = fullText ? note.text : preview(note.text);
  return `${index + 1}. [${note.id}] ${note.createdAt}${sent}\n${indent(body)}`;
}

function listText(notes) {
  if (notes.length === 0) return "Заметок нет.";
  const total = notes.reduce((sum, note) => sum + note.text.length, 0);
  const fullText = total <= LIST_TEXT_BUDGET;
  const tail = fullText ? "" : `\n\n(текст заметок сокращён до ${PREVIEW_LENGTH} символов; полный текст — в structuredContent.notes)`;
  const head = `${notes.length} ${plural(notes.length, ["заметка", "заметки", "заметок"])} (новые сверху):\n\n`;
  return head + notes.map((note, index) => noteLine(index, note, fullText)).join("\n\n") + tail;
}

// --- ресурс панели ---

server.registerResource(
  "zcode-notes-panel",
  PANEL_URI,
  { title: "Заметки", description: "Панель заметок: черновики промтов, копирование и добавление в чат", mimeType: MIME_HTML },
  async (uri) => ({ contents: [{ uri: uri.href, mimeType: MIME_HTML, text: readUi("panel.html") }] }),
);

// --- инструменты ---

server.registerTool(
  "notes_list",
  {
    title: "Список заметок",
    description: "Заметки пользователя из панели «Заметки» (черновики промтов и мысли на потом). Возвращает id, текст, время создания и время добавления в чат (sentAt — текст был прикреплён к полю ввода чата, но мог остаться не отправленным); новые сверху.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  wrap(async () => {
    const notes = store.list();
    return ok(listText(notes), { notes, total: notes.length });
  }),
);

server.registerTool(
  "notes_add",
  {
    title: "Добавить заметку",
    description: "Добавляет заметку в панель «Заметки». Пользователь потом скопирует её или добавит в чат.",
    inputSchema: { text: z.string().min(1).max(MAX_TEXT_LENGTH).describe("Текст заметки или промта") },
  },
  wrap(async ({ text }) => {
    const note = store.add(text);
    return ok(`Заметка добавлена: ${note.id}`, { note });
  }),
);

server.registerTool(
  "notes_update",
  {
    title: "Изменить заметку",
    description: "Меняет текст заметки или отметку «добавлено в чат» (текст прикреплён к полю ввода чата). Правка текста снимает отметку.",
    inputSchema: {
      id: z.string().min(1).max(64).describe("id заметки из notes_list"),
      text: z.string().min(1).max(MAX_TEXT_LENGTH).optional().describe("Новый текст заметки"),
      sentAt: z.string().datetime().nullable().optional().describe("Время добавления текста в поле ввода чата (ISO 8601) либо null, чтобы снять отметку"),
    },
  },
  wrap(async ({ id, text, sentAt }) => {
    if (text === undefined && sentAt === undefined) {
      throw new StoreError("NOTHING_TO_CHANGE", "укажите text или sentAt");
    }
    const note = store.update(id, { text, sentAt });
    return ok(`Заметка обновлена: ${note.id}`, { note });
  }),
);

server.registerTool(
  "notes_delete",
  {
    title: "Удалить заметку",
    description: "Удаляет заметку из панели «Заметки» безвозвратно.",
    inputSchema: { id: z.string().min(1).max(64).describe("id заметки из notes_list") },
    annotations: { destructiveHint: true },
  },
  wrap(async ({ id }) => {
    const { removed, note } = store.remove(id);
    return ok(removed ? `Заметка удалена: ${id}` : `Заметки ${id} уже не было`, { removed, note });
  }),
);

// --- служебное ---

function readUi(relative) {
  return fs.readFileSync(path.join(UI_DIR, relative), "utf8");
}

const transport = new StdioServerTransport();
await server.connect(transport);

process.stderr.write(`zcode-notes ${VERSION}: заметки в ${store.file}\n`);

process.on("uncaughtException", (error) => {
  process.stderr.write(`zcode-notes server: ${error?.stack ?? error}\n`);
});
