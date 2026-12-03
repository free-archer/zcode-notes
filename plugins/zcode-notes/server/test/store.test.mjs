import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  MAX_NOTES, MAX_TEXT_LENGTH, STORE_VERSION, StoreError, createStore, dataDir, normalizeText,
  readState, storePath, writeState,
} from "../store.mjs";

function tempFile() {
  // Файл лежит во вложенном каталоге, которого ещё нет: хранилище должно
  // создавать путь само.
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "zcode-notes-store-")), "nested", "notes.json");
}

function tempStore() {
  return createStore(tempFile());
}

function codeOf(action) {
  try {
    action();
    return null;
  } catch (error) {
    assert.ok(error instanceof StoreError, `ожидался StoreError, получен ${error}`);
    return error.code;
  }
}

// Подавляем ожидаемые сообщения в stderr на время проверки.
function quietStderr(action) {
  const original = process.stderr.write;
  let logged = "";
  process.stderr.write = (chunk) => {
    logged += String(chunk);
    return true;
  };
  try {
    return { value: action(), logged };
  } finally {
    process.stderr.write = original;
  }
}

test("пустое хранилище: файла нет, список пуст, чтение файл не создаёт", () => {
  const store = tempStore();
  assert.deepEqual(store.list(), []);
  assert.equal(fs.existsSync(store.file), false);
});

test("add: поля, порядок «новые сверху», нормализация текста", () => {
  const store = tempStore();
  const first = store.add("  первая  ");
  store.add("вторая\r\nстрока\r\n");
  const third = store.add("третья");

  assert.deepEqual(Object.keys(first).sort(), ["createdAt", "id", "sentAt", "text", "updatedAt"]);
  assert.equal(first.text, "первая");
  assert.equal(first.sentAt, null);
  assert.equal(first.updatedAt, first.createdAt);
  assert.match(first.id, /^[0-9a-f-]{36}$/u);
  assert.equal(Date.parse(first.createdAt) <= Date.parse(third.createdAt), true);

  const notes = store.list();
  assert.deepEqual(notes.map((note) => note.text), ["третья", "вторая\nстрока", "первая"]);
  assert.notEqual(notes[0].id, notes[1].id);
});

test("add: отклоняет пустой, не-строковый и слишком длинный текст", () => {
  const store = tempStore();
  assert.equal(codeOf(() => store.add("   \n  ")), "TEXT_EMPTY");
  assert.equal(codeOf(() => store.add(null)), "TEXT_INVALID");
  assert.equal(codeOf(() => store.add(undefined)), "TEXT_INVALID");
  assert.equal(codeOf(() => store.add("x".repeat(MAX_TEXT_LENGTH + 1))), "TEXT_TOO_LONG");
  assert.equal(store.add("x".repeat(MAX_TEXT_LENGTH)).text.length, MAX_TEXT_LENGTH);
  assert.deepEqual(store.list().map((note) => note.text.length), [MAX_TEXT_LENGTH]);
});

test("данные переживают новый экземпляр хранилища (тот же файл)", () => {
  const file = tempFile();
  createStore(file).add("сохранённая заметка");
  const again = createStore(file);
  assert.deepEqual(again.list().map((note) => note.text), ["сохранённая заметка"]);
});

test("файл: версия, режим 0600, атомарная запись без остаточных временных файлов", () => {
  const file = tempFile();
  const store = createStore(file);
  store.add("текст");
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(raw.version, STORE_VERSION);
  assert.equal(raw.notes.length, 1);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["notes.json"]);
});

test("update: текст меняет updatedAt и снимает отметку о добавлении в чат", () => {
  const store = tempStore();
  const note = store.add("было");
  store.update(note.id, { sentAt: "2026-12-02T10:00:00.000Z" });
  const sent = store.list()[0];
  assert.equal(sent.sentAt, "2026-12-02T10:00:00.000Z");

  const edited = store.update(note.id, { text: "стало" });
  assert.equal(edited.text, "стало");
  assert.equal(edited.sentAt, null, "после правки отметка устаревает");
  assert.equal(edited.updatedAt >= sent.updatedAt, true);

  // Тот же текст повторно — это не правка, отметка не трогается.
  store.update(note.id, { sentAt: "2026-12-02T11:30:00.000Z" });
  assert.equal(store.update(note.id, { text: "стало" }).sentAt, "2026-12-02T11:30:00.000Z");
  // Явный null снимает отметку.
  assert.equal(store.update(note.id, { sentAt: null }).sentAt, null);
});

test("update: проверки — неизвестная заметка, пустой текст, неверная дата", () => {
  const store = tempStore();
  const note = store.add("заметка");
  assert.equal(codeOf(() => store.update("нет-такой", { sentAt: null })), "NOTE_NOT_FOUND");
  assert.equal(codeOf(() => store.update(note.id, { text: " " })), "TEXT_EMPTY");
  assert.equal(codeOf(() => store.update(note.id, { sentAt: "завтра" })), "TIMESTAMP_INVALID");
  // Неудачная операция не трогает файл.
  assert.deepEqual(store.list().map((item) => [item.text, item.sentAt]), [["заметка", null]]);
});

test("remove: удаляет, повторное удаление сообщает removed=false", () => {
  const store = tempStore();
  const first = store.add("первая");
  const second = store.add("вторая");
  const removed = store.remove(first.id);
  assert.equal(removed.removed, true);
  assert.equal(removed.note.text, "первая");
  assert.deepEqual(store.list().map((note) => note.id), [second.id]);
  assert.deepEqual(store.remove(first.id), { removed: false, note: null });
});

test("два хранилища на одном файле видят правки друг друга", () => {
  const file = tempFile();
  const left = createStore(file);
  const right = createStore(file);
  const a = left.add("слева");
  right.add("справа");
  right.remove(a.id);
  left.add("ещё слева");
  assert.deepEqual(createStore(file).list().map((note) => note.text), ["ещё слева", "справа"]);
});

test("лимит количества заметок", () => {
  const file = tempFile();
  const store = createStore(file);
  const state = { version: STORE_VERSION, notes: [] };
  const stamp = "2026-12-02T00:00:00.000Z";
  for (let index = 0; index < MAX_NOTES; index += 1) {
    state.notes.push({ id: `note-${index}`, text: `заметка ${index}`, createdAt: stamp, updatedAt: stamp, sentAt: null });
  }
  writeState(file, state);
  assert.equal(codeOf(() => store.add("лишняя")), "TOO_MANY_NOTES");
  store.remove("note-0");
  assert.equal(store.add("место освободилось").text, "место освободилось");
});

test("повреждённый файл: копия остаётся рядом, список начинается заново", () => {
  const file = tempFile();
  const store = createStore(file);
  store.add("будет потеряна");
  fs.writeFileSync(file, "{ это не json");

  const { value: notes, logged } = quietStderr(() => store.list());
  assert.deepEqual(notes, []);
  assert.match(logged, /повреждён/u);
  const aside = fs.readdirSync(path.dirname(file)).find((name) => name.startsWith("notes.json.corrupt-"));
  assert.ok(aside, "повреждённый файл сохранён рядом");
  assert.equal(fs.readFileSync(path.join(path.dirname(file), aside), "utf8"), "{ это не json");

  // Запись спокойно работает дальше.
  store.add("после восстановления");
  assert.deepEqual(store.list().map((note) => note.text), ["после восстановления"]);
});

test("невалидная структура файла тоже запускает восстановление", () => {
  const file = tempFile();
  writeState(file, { version: 1, items: [] });
  const { value } = quietStderr(() => createStore(file).list());
  assert.deepEqual(value, []);
});

test("испорченные записи пропускаются, остальные читаются", () => {
  const file = tempFile();
  writeState(file, {
    version: STORE_VERSION,
    notes: [
      { id: "ok-1", text: "нормальная", createdAt: "2026-12-02T09:00:00.000Z" },
      { id: "broken-text", text: "   ", createdAt: "2026-12-02T09:01:00.000Z" },
      { id: "broken-date", text: "текст", createdAt: "не дата" },
      { text: "без id", createdAt: "2026-12-02T09:02:00.000Z" },
      { id: "bad-sent", text: "плохая дата добавления в чат", createdAt: "2026-12-02T09:03:00.000Z", sentAt: "вчера" },
      "строка вместо объекта",
      null,
    ],
  });
  const { notes } = readState(file);
  assert.deepEqual(notes.map((note) => note.id), ["ok-1", "bad-sent"]);
  assert.deepEqual([notes[0].updatedAt, notes[0].sentAt], ["2026-12-02T09:00:00.000Z", null]);
  assert.equal(notes[1].sentAt, null);
});

test("dataDir: ZCODE_PLUGIN_DATA важнее XDG, запасной путь — по умолчанию", () => {
  assert.equal(dataDir({ ZCODE_PLUGIN_DATA: "/tmp/plugin-data" }), "/tmp/plugin-data");
  assert.equal(dataDir({ ZCODE_PLUGIN_DATA: "  ", XDG_DATA_HOME: "/tmp/xdg" }), "/tmp/xdg/zcode-notes");
  assert.equal(dataDir({ XDG_DATA_HOME: "/tmp/xdg" }), "/tmp/xdg/zcode-notes");
  assert.equal(dataDir({}), path.join(os.homedir(), ".local", "share", "zcode-notes"));
  assert.equal(storePath({ ZCODE_PLUGIN_DATA: "/tmp/plugin-data" }), "/tmp/plugin-data/notes.json");
});

test("normalizeText: унифицирует переносы и снимает концевые пробелы", () => {
  assert.equal(normalizeText("\r\n  строка 1  \nстрока 2\n\n"), "строка 1  \nстрока 2");
  assert.equal(normalizeText("одна строка\r"), "одна строка");
});
