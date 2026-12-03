// Хранилище заметок плагина zcode-notes.
//
// Один JSON-файл. Файл общий для всех чатов ZCode, а процессы сервера могут
// идти параллельно (изоляция «workspace»), поэтому перед каждой операцией
// файл читается заново, а запись идёт атомарно: временный файл и rename.
// В проект ничего не пишем.
//
// Путь: каталог данных плагина ZCODE_PLUGIN_DATA, иначе
// $XDG_DATA_HOME/zcode-notes (по умолчанию ~/.local/share/zcode-notes).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

export const STORE_VERSION = 1;
export const MAX_TEXT_LENGTH = 100_000;
export const MAX_NOTES = 5000;

export class StoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "StoreError";
    this.code = code;
  }
}

export function dataDir(env = process.env) {
  const pluginData = typeof env.ZCODE_PLUGIN_DATA === "string" ? env.ZCODE_PLUGIN_DATA.trim() : "";
  if (pluginData) return path.resolve(pluginData);
  const xdg = typeof env.XDG_DATA_HOME === "string" ? env.XDG_DATA_HOME.trim() : "";
  return path.join(xdg || path.join(os.homedir(), ".local", "share"), "zcode-notes");
}

export function storePath(env = process.env) {
  return path.join(dataDir(env), "notes.json");
}

// Текст хранится как набран: переносы строк унифицируются, концевые
// пробелы снимаются. Внутренние пустые строки и отступы сохраняются.
export function normalizeText(text) {
  if (typeof text !== "string") {
    throw new StoreError("TEXT_INVALID", "текст заметки должен быть строкой");
  }
  const value = text.replace(/\r\n?/g, "\n").trim();
  if (value === "") {
    throw new StoreError("TEXT_EMPTY", "текст заметки пуст");
  }
  if (value.length > MAX_TEXT_LENGTH) {
    throw new StoreError("TEXT_TOO_LONG", `текст заметки длиннее ${MAX_TEXT_LENGTH} символов`);
  }
  return value;
}

export function normalizeTimestamp(value, field) {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    throw new StoreError("TIMESTAMP_INVALID", `${field} должен быть датой ISO 8601`);
  }
  return new Date(value).toISOString();
}

function emptyState() {
  return { version: STORE_VERSION, notes: [] };
}

// Испорченная запись не должна ломать весь список: такие записи
// пропускаются, остальные показываются.
function normalizeNote(raw) {
  if (raw === null || typeof raw !== "object") return null;
  if (typeof raw.id !== "string" || raw.id === "") return null;
  let text;
  try {
    text = normalizeText(raw.text);
  } catch {
    return null;
  }
  let createdAt;
  try {
    createdAt = normalizeTimestamp(raw.createdAt, "createdAt");
  } catch {
    return null;
  }
  const updatedAt = raw.updatedAt === undefined
    ? createdAt
    : safeTimestamp(raw.updatedAt, createdAt);
  const sentAt = raw.sentAt === undefined || raw.sentAt === null
    ? null
    : safeTimestamp(raw.sentAt, null);
  return { id: raw.id, text, createdAt, updatedAt, sentAt };
}

function safeTimestamp(value, fallback) {
  try {
    return normalizeTimestamp(value, "timestamp");
  } catch {
    return fallback;
  }
}

// Неудобочитаемый файл убираем рядом (notes.json.corrupt-<метка>) и
// начинаем с пустого списка, чтобы панель не осталась заблокированной.
function recover(file, raw) {
  const aside = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(aside, raw, { encoding: "utf8", mode: 0o600, flag: "wx" });
  } catch (error) {
    process.stderr.write(`zcode-notes: не удалось сохранить повреждённый файл: ${error?.message ?? error}\n`);
  }
  process.stderr.write(`zcode-notes: файл заметок повреждён, начат новый. Прежний: ${aside}\n`);
  return emptyState();
}

export function readState(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return emptyState();
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return recover(file, raw);
  }
  if (parsed === null || typeof parsed !== "object" || !Array.isArray(parsed.notes)) {
    return recover(file, raw);
  }
  return { version: STORE_VERSION, notes: parsed.notes.map(normalizeNote).filter(Boolean) };
}

export function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(state, null, 1)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Временный файл мог не создаться — удалять нечего.
    }
    throw error;
  }
}

function noteView(note) {
  return { ...note };
}

export function createStore(file = storePath()) {
  // Каждая операция читает файл заново: изменения из другого чата ZCode
  // не затираются устаревшей копией в памяти.
  function mutate(change) {
    const state = readState(file);
    const result = change(state);
    writeState(file, state);
    return result;
  }

  function find(state, id) {
    const note = state.notes.find((item) => item.id === id);
    if (!note) throw new StoreError("NOTE_NOT_FOUND", "заметка не найдена — возможно, она уже удалена");
    return note;
  }

  return {
    file,
    // Новые сверху.
    list() {
      return readState(file).notes.map(noteView).reverse();
    },
    add(text, { createdAt } = {}) {
      const value = normalizeText(text);
      const stamp = createdAt === undefined ? new Date().toISOString() : normalizeTimestamp(createdAt, "createdAt");
      return mutate((state) => {
        if (state.notes.length >= MAX_NOTES) {
          throw new StoreError("TOO_MANY_NOTES", `хранится не больше ${MAX_NOTES} заметок — удалите лишние`);
        }
        const note = { id: randomUUID(), text: value, createdAt: stamp, updatedAt: stamp, sentAt: null };
        state.notes.push(note);
        return noteView(note);
      });
    },
    update(id, { text, sentAt } = {}) {
      return mutate((state) => {
        const note = find(state, id);
        if (text !== undefined) {
          const value = normalizeText(text);
          // После правки отметка «добавлено в чат» устаревает: в чате остался старый текст.
          if (value !== note.text) note.sentAt = null;
          note.text = value;
          note.updatedAt = new Date().toISOString();
        }
        if (sentAt !== undefined) {
          note.sentAt = sentAt === null ? null : normalizeTimestamp(sentAt, "sentAt");
        }
        return noteView(note);
      });
    },
    remove(id) {
      return mutate((state) => {
        const index = state.notes.findIndex((item) => item.id === id);
        if (index === -1) return { removed: false, note: null };
        const [note] = state.notes.splice(index, 1);
        return { removed: true, note: noteView(note) };
      });
    },
  };
}
