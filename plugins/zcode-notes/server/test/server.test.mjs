import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { BUNDLE, SERVER_DIR, UI_DIR, listNotes, manifest, runBundle, startServer, tempDir } from "./helpers.mjs";

const TOOL_NAMES = ["notes_add", "notes_delete", "notes_list", "notes_update"];
const PANEL_URI = "ui://zcode-notes/panel.html";

async function withServer(action) {
  const dataDir = tempDir();
  const server = await startServer(dataDir);
  try {
    return await action({ ...server, dataDir });
  } finally {
    await server.stop();
  }
}

function errorCode(result) {
  return result.structuredContent?.error?.code ?? null;
}

test("рукопожатие: имя и версия как в манифесте, объявлены tools и resources", async () => {
  await withServer(async ({ client }) => {
    const plugin = manifest();
    assert.equal(client.getServerVersion()?.name, plugin.name);
    assert.equal(client.getServerVersion()?.version, plugin.version, "версия сборки взята из манифеста");
    assert.equal(JSON.parse(fs.readFileSync(path.join(SERVER_DIR, "package.json"), "utf8")).version, plugin.version, "server/package.json не разошёлся с манифестом");
    const capabilities = client.getServerCapabilities();
    assert.ok(capabilities?.tools, "есть tools");
    assert.ok(capabilities?.resources, "есть resources");
  });
});

test("tools/list: ровно четыре инструмента notes_*, у notes_delete — destructiveHint", async () => {
  await withServer(async ({ client }) => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), TOOL_NAMES);
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
    assert.equal(byName.notes_list.annotations?.readOnlyHint, true);
    assert.equal(byName.notes_delete.annotations?.destructiveHint, true);
    assert.ok(byName.notes_add.description.length > 20, "описание для модели заполнено");
    assert.equal(byName.notes_add.inputSchema.required.join(), "text");
    assert.equal(byName.notes_update.inputSchema.required.join(), "id");
  });
});

test("ресурс панели: uri, mime-тип, содержимое совпадает с ui/panel.html", async () => {
  await withServer(async ({ client }) => {
    const { resources } = await client.listResources();
    assert.ok(resources.some((resource) => resource.uri === PANEL_URI));
    const { contents } = await client.readResource({ uri: PANEL_URI });
    assert.equal(contents.length, 1);
    assert.equal(contents[0].mimeType, "text/html;profile=mcp-app");
    const html = contents[0].text;
    assert.equal(html, fs.readFileSync(path.join(UI_DIR, "panel.html"), "utf8"));
    assert.match(html, /<title>Заметки<\/title>/u);
    assert.match(html, /id="save"/u);
    assert.match(html, /<script>/u);
    assert.doesNotMatch(html, /<script[^>]+src=/u, "внешних ссылок в песочнице не загрузить");
  });
});

test("полный цикл: запись → список → отметка о добавлении в чат → правка → удаление", async () => {
  await withServer(async ({ client }) => {
    const first = await client.callTool({ name: "notes_add", arguments: { text: "  первый промт  " } });
    assert.equal(first.isError, undefined);
    assert.equal(first.structuredContent.note.text, "первый промт");
    const second = await client.callTool({ name: "notes_add", arguments: { text: "вторая\r\nстрока" } });
    const third = await client.callTool({ name: "notes_add", arguments: { text: "третья" } });

    const listed = await client.callTool({ name: "notes_list", arguments: {} });
    const notes = listed.structuredContent.notes;
    assert.equal(listed.structuredContent.total, 3);
    assert.deepEqual(notes.map((note) => note.id), [third.structuredContent.note.id, second.structuredContent.note.id, first.structuredContent.note.id]);
    assert.equal(notes[1].text, "вторая\nстрока");
    assert.match(listed.content[0].text, /3 заметки/u);
    assert.match(listed.content[0].text, /вторая\n {4}строка/u, "многострочный текст виден модели целиком");

    const marked = await client.callTool({
      name: "notes_update",
      arguments: { id: notes[2].id, sentAt: "2026-12-02T12:00:00.000Z" },
    });
    assert.equal(marked.structuredContent.note.sentAt, "2026-12-02T12:00:00.000Z");
    assert.match((await client.callTool({ name: "notes_list", arguments: {} })).content[0].text, /добавлено в чат 2026-12-02T12:00:00\.000Z/u);

    const edited = await client.callTool({
      name: "notes_update",
      arguments: { id: notes[2].id, text: "исправленный промт" },
    });
    assert.equal(edited.structuredContent.note.text, "исправленный промт");
    assert.equal(edited.structuredContent.note.sentAt, null, "правка снимает отметку");

    const removed = await client.callTool({ name: "notes_delete", arguments: { id: notes[0].id } });
    assert.equal(removed.structuredContent.removed, true);
    assert.deepEqual((await listNotes(client)).map((note) => note.text), ["вторая\nстрока", "исправленный промт"]);
    const again = await client.callTool({ name: "notes_delete", arguments: { id: notes[0].id } });
    assert.equal(again.structuredContent.removed, false);
    assert.equal(again.isError, undefined, "повторное удаление — не ошибка");
  });
});

test("ошибки инструментов: структурированный код и isError", async () => {
  await withServer(async ({ client }) => {
    const empty = await client.callTool({ name: "notes_add", arguments: { text: "   " } });
    assert.equal(empty.isError, true);
    assert.equal(errorCode(empty), "TEXT_EMPTY");
    assert.match(empty.content[0].text, /^TEXT_EMPTY: /u);

    const nothing = await client.callTool({ name: "notes_update", arguments: { id: "нет-такой" } });
    assert.equal(errorCode(nothing), "NOTHING_TO_CHANGE");

    const missing = await client.callTool({ name: "notes_update", arguments: { id: "нет-такой", sentAt: null } });
    assert.equal(errorCode(missing), "NOTE_NOT_FOUND");

    // Пустая строка и неверный тип отбиваются схемой инструмента.
    const invalid = await client.callTool({ name: "notes_add", arguments: { text: "" } });
    assert.equal(invalid.isError, true);
    const wrongType = await client.callTool({ name: "notes_add", arguments: { text: 42 } });
    assert.equal(wrongType.isError, true);

    assert.deepEqual(await listNotes(client), []);
  });
});

test("сохранение между запусками сервера, файл лежит в ZCODE_PLUGIN_DATA", async () => {
  const dataDir = tempDir();
  const first = await startServer(dataDir);
  const added = await first.client.callTool({ name: "notes_add", arguments: { text: "пережить перезапуск" } });
  const log = first.stderr();
  assert.match(log, new RegExp(`заметки в ${dataDir}/notes\\.json`), "путь к файлу печатается в stderr");
  await first.stop();

  const file = path.join(dataDir, "notes.json");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(raw.notes[0].text, "пережить перезапуск");

  const second = await startServer(dataDir);
  try {
    const notes = await listNotes(second.client);
    assert.deepEqual(notes.map((note) => [note.id, note.text]), [[added.structuredContent.note.id, "пережить перезапуск"]]);
  } finally {
    await second.stop();
  }
});

test("без ZCODE_PLUGIN_DATA хранилище уходит в XDG_DATA_HOME, cwd не важен", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport, getDefaultEnvironment } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const xdg = tempDir("zcode-notes-xdg-");
  const cwd = tempDir("zcode-notes-cwd-");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BUNDLE],
    cwd,
    env: { ...getDefaultEnvironment(), XDG_DATA_HOME: xdg },
    stderr: "pipe",
  });
  const client = new Client({ name: "zcode-notes-test", version: "0.1.0" });
  await client.connect(transport);
  try {
    await client.callTool({ name: "notes_add", arguments: { text: "в каталоге данных пользователя" } });
    assert.equal(fs.existsSync(path.join(xdg, "zcode-notes", "notes.json")), true);
    assert.deepEqual(fs.readdirSync(cwd), [], "в рабочий каталог ничего не пишется");
  } finally {
    await client.close();
  }
});

test("бандл стартует без аргументов и отвечает на initialize по stdio", async () => {
  const run = await runBundle({
    input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2026-01-26", capabilities: {}, clientInfo: { name: "raw", version: "0" } } })}\n`,
  });
  // После EOF на stdin транспорт закрывается — процесс завершается сам.
  assert.equal(run.stderr.startsWith(`zcode-notes ${manifest().version}`), true, `stderr: ${run.stderr}`);
  assert.match(run.stdout, /"serverInfo":\{"name":"zcode-notes"/u);
});
