// Панель в настоящем Chrome на стенде-имитации хоста (harness/host.html):
// та же песочница, тот же протокол MCP Apps, настоящий сервер и настоящее
// хранилище. Проверяются сценарии пользователя целиком.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import puppeteer from "puppeteer-core";
import { findChrome, listNotes, manifest, startServer, tempDir } from "./helpers.mjs";
import { openPanel, panelFrame, panelHelpers, startHarness } from "./harness/browser.mjs";

// Скриншоты складываются сюда, если задан ZCODE_NOTES_SHOTS — посмотреть глазами.
const SHOTS = process.env.ZCODE_NOTES_SHOTS || "";

const chrome = findChrome();

async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, name) });
}

test("панель: полный сценарий пользователя", { skip: chrome ? false : "Chrome не найден (задайте CHROME_PATH)" }, async () => {
  const dataDir = tempDir();
  const harness = await startHarness();
  let server = await startServer(dataDir);
  harness.attach(server.client);
  const browser = await puppeteer.launch({
    executablePath: chrome,
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
  });
  try {
    const { page, errors, log, mode } = await openPanel(browser, harness.url);
    let panel = panelHelpers(page, panelFrame(page));
    // Перезагрузка страницы: фрейм панели пересоздаётся, помощники — тоже.
    const reload = async () => {
      await page.reload({ waitUntil: "load" });
      await page.waitForFunction(() => window.appReady === true, { timeout: 20000 });
      panel = panelHelpers(page, panelFrame(page));
    };

    // --- старт ---
    await panel.until((s) => s.title === "Заметок пока нет", "пустое состояние после подключения");
    assert.equal((await panel.state()).saveDisabled, true, "с пустым полем «Записать» недоступна");
    const handshake = (await log()).initialize;
    assert.equal(handshake.appInfo.name, "zcode-notes");
    assert.equal(handshake.appInfo.version, manifest().version, "версия панели взята из манифеста");
    assert.equal(handshake.protocolVersion, "2026-01-26");
    assert.equal(await panel.theme(), "light", "тема хоста применена к <html>");
    assert.equal(await panel.bg(), "rgb(255, 255, 255)");
    const start = await panel.state();
    assert.equal(start.headingIcon, "note", "значок в заголовке");
    assert.equal(start.saveIcon, "plus", "значок у кнопки «Записать»");
    assert.equal(start.iconsDrawn, true, "значки нарисованы");

    // --- запись кнопкой ---
    await panel.stubClipboard();
    await panel.type("Первый промт: сделай обзор модуля");
    assert.equal((await panel.state()).saveDisabled, false);
    await panel.clickSave();
    await panel.until((s) => s.count === "1 заметка", "счётчик после первой записи");
    let state = await panel.state();
    assert.equal(state.cards.length, 1);
    assert.equal(state.cards[0].text, "Первый промт: сделай обзор модуля");
    assert.equal(state.input, "", "поле очищено после записи");
    assert.equal(state.status, "Записано.");
    assert.match(state.cards[0].meta, /^сегодня, \d\d:\d\d$/u);
    assert.deepEqual(state.cards[0].buttons, ["Скопировать", "Передать в чат", "Удалить"]);
    assert.deepEqual(state.cards[0].icons, ["copy", "chat", "trash"]);
    assert.deepEqual(state.cards[0].shownLabels, ["Скопировать", "Передать в чат", "Удалить"], "в широкой панели подписи видны");
    assert.equal(state.cards[0].oneRow, true, "действия в один ряд");
    assert.equal(state.iconsDrawn, true);
    const firstId = state.cards[0].id;

    // --- запись по Ctrl+Enter, многострочный текст ---
    await panel.type("Вторая заметка\nиз двух строк\n\nи с пустой строкой");
    await panel.ctrlEnter();
    await panel.until((s) => s.count === "2 заметки", "счётчик после Ctrl+Enter");
    state = await panel.state();
    assert.equal(state.cards[0].text, "Вторая заметка\nиз двух строк\n\nи с пустой строкой", "переносы сохранены, новые сверху");
    assert.equal(state.cards[1].id, firstId);

    // --- длинная заметка сворачивается ---
    const long = Array.from({ length: 9 }, (_, index) => `строка ${index + 1} длинной заметки`).join("\n");
    await panel.type(long);
    await panel.ctrlEnter();
    await panel.until((s) => s.count === "3 заметки", "счётчик после третьей записи");
    state = await panel.state();
    assert.equal(state.cards[0].clamped, true, "длинный текст свёрнут");
    assert.deepEqual(state.cards[0].buttons, ["Показать полностью", "Скопировать", "Передать в чат", "Удалить"]);
    assert.deepEqual(state.cards[0].icons, ["chevronDown", "copy", "chat", "trash"]);
    await panel.clickCardButton(0, "Показать полностью");
    state = await panel.until((s) => !s.cards[0].clamped, "развёрнута");
    assert.deepEqual([state.cards[0].buttons[0], state.cards[0].icons[0]], ["Свернуть", "chevronUp"]);
    await panel.clickCardButton(0, "Свернуть");
    await panel.until((s) => s.cards[0].clamped, "снова свёрнута");
    assert.deepEqual((await listNotes(server.client)).map((note) => note.id), [state.cards[0].id, state.cards[1].id, firstId]);

    // --- копирование ---
    await panel.clickCardButton(2, "Скопировать");
    state = await panel.until((s) => s.cards[2].copied, "метка «Скопировано»");
    assert.deepEqual(await panel.copied(), ["Первый промт: сделай обзор модуля"]);
    assert.equal(state.status, "Заметка скопирована в буфер обмена.");
    assert.equal(state.statusKind, "ok");

    // Клик по тексту заметки тоже копирует — всю заметку.
    await panel.clickCardText(1);
    await panel.until((s) => s.cards[1].copied, "метка после клика по тексту");
    assert.equal((await panel.copied()).at(-1), "Вторая заметка\nиз двух строк\n\nи с пустой строкой");

    // Песочница отказала в navigator.clipboard — работает запасной путь.
    await panel.stubClipboard({ clipboard: "reject" });
    await panel.clickCardButton(2, "Скопировать");
    await panel.until((s) => s.status.includes("скопирована"), "запасной путь копирования");
    assert.deepEqual(await panel.exec(), ["copy"]);

    // navigator.clipboard нет вообще — сразу запасной путь.
    await panel.stubClipboard({ clipboard: "absent" });
    await panel.clickCardButton(2, "Скопировать");
    await panel.until((s) => s.status.includes("скопирована"), "копирование без Clipboard API");
    assert.deepEqual(await panel.exec(), ["copy"]);

    // Буфер недоступен целиком — заметка выделяется, чтобы снять Ctrl+C.
    await panel.stubClipboard({ clipboard: "reject", exec: false });
    await panel.clickCardButton(2, "Скопировать");
    await panel.until((s) => s.status.includes("недоступен"), "сообщение о недоступном буфере");
    state = await panel.state();
    assert.equal(state.statusKind, "error");
    assert.deepEqual(await panel.exec(), ["copy"]);
    await panel.clickCardText(2);
    state = await panel.until((s) => s.selection.length > 0, "текст заметки выделен");
    assert.equal(state.selection, "Первый промт: сделай обзор модуля");
    await panel.clearSelection();
    await panel.stubClipboard();

    // --- добавление в чат без отправки ---
    await panel.clickCardButton(2, "Передать в чат");
    state = await panel.until((s) => s.status.startsWith("Добавлено в чат"), "текст добавлен в чат");
    let hostLog = await log();
    assert.deepEqual(hostLog.sent, [], "панель ничего не отправляет в чат сама");
    assert.equal(hostLog.context.length, 1, "одно вложение в поле ввода");
    assert.deepEqual(hostLog.context[0], {
      content: [{ type: "text", text: 'Сообщение пользователя — приложено из панели «Заметки»:\n\nПервый промт: сделай обзор модуля' }],
    });
    assert.match(state.cards[2].meta, /добавлено в чат · сегодня, \d\d:\d\d/u);
    const stored = await listNotes(server.client);
    assert.equal(stored.find((note) => note.id === firstId).sentAt !== null, true, "отметка сохранена на сервере");
    assert.deepEqual(state.cards[2].buttons, ["Скопировать", "Передать в чат", "Удалить"], "кнопка снова активна после добавления");
    assert.ok(state.cards.every((card) => card.disabled.every((flag) => flag === false)), "после добавления все кнопки доступны");
    // Увести курсор с кнопки, чтобы скриншот не поймал состояние наведения.
    await page.mouse.move(2, 720);
    await shot(page, "panel-1-light.png");

    // Другая заметка — новое вложение (в хосте оно заменяет предыдущее от панели).
    await panel.clickCardButton(0, "Передать в чат");
    await panel.until((s) => s.cards[0].meta.includes("добавлено в чат"), "вторая заметка добавлена в чат");
    hostLog = await log();
    assert.equal(hostLog.context.length, 2);
    assert.ok(hostLog.context[1].content[0].text.endsWith(long), "текст заметки уходит целиком");
    assert.deepEqual(hostLog.sent, []);

    // Чата нет: заметка хотя бы уходит в буфер, отметка не ставится.
    mode("nochat");
    await panel.clickCardButton(1, "Передать в чат");
    state = await panel.until((s) => s.status.includes("Чат не открыт"), "сообщение об отсутствии чата");
    assert.ok(state.status.includes("Текст скопирован"), state.status);
    assert.equal(state.statusKind, "", "это не ошибка — текст уже в буфере");
    assert.deepEqual(await panel.copied(), ["Вторая заметка\nиз двух строк\n\nи с пустой строкой"]);
    assert.equal((await listNotes(server.client)).find((note) => note.id === state.cards[1].id).sentAt, null);

    // Хост отказал по другой причине, буфер недоступен — ошибка остаётся на экране.
    mode("broken");
    await panel.stubClipboard({ clipboard: "reject", exec: false });
    await panel.clickCardButton(1, "Передать в чат");
    state = await panel.until((s) => s.status.includes("Не удалось добавить в чат"), "непредвиденный отказ хоста");
    assert.ok(state.status.includes("Plugin UI bridge is down"), state.status);
    assert.equal(state.statusKind, "error");
    await panel.until((s) => s.cards.every((card) => card.disabled.every((flag) => flag === false)), "кнопка снова активна после отказа");
    mode("ok");
    await panel.stubClipboard();

    // --- удаление в два шага ---
    const secondId = state.cards[1].id;
    await panel.clickCardButton(1, "Удалить");
    state = await panel.until((s) => s.cards[1].confirming, "подтверждение удаления");
    assert.deepEqual(state.cards[1].buttons, ["Да, удалить", "Отмена"]);
    assert.deepEqual(state.cards[1].icons, ["trash", "close"]);
    assert.equal(state.cards[1].oneRow, true, "подтверждение в один ряд");
    await panel.clickCardButton(1, "Отмена");
    state = await panel.until((s) => !s.cards[1].confirming, "отмена подтверждения");
    assert.equal((await listNotes(server.client)).length, 3, "отмена ничего не удаляет");

    await panel.clickCardButton(1, "Удалить");
    await panel.until((s) => s.cards[1].confirming, "снова подтверждение");
    await panel.clickOutside();
    await panel.until((s) => !s.cards.some((card) => card.confirming), "клик мимо снимает подтверждение");

    await panel.clickCardButton(1, "Удалить");
    await panel.until((s) => s.cards[1].confirming, "подтверждение перед удалением");
    await panel.clickCardButton(1, "Да, удалить");
    state = await panel.until((s) => s.count === "2 заметки", "счётчик после удаления");
    assert.equal(state.status, "Заметка удалена.");
    assert.deepEqual((await listNotes(server.client)).map((note) => note.id).includes(secondId), false);

    // --- перезапуск панели и сервера: всё на месте ---
    await reload();
    await panel.until((s) => s.count === "2 заметки", "заметки после перезагрузки страницы");
    state = await panel.state();
    assert.match(state.cards[1].meta, /добавлено в чат/u, "отметка пережила перезагрузку");
    assert.equal(state.cards[1].id, firstId);

    await server.stop();
    server = await startServer(dataDir);
    harness.attach(server.client);
    await reload();
    await panel.until((s) => s.count === "2 заметки", "заметки после перезапуска сервера");

    // --- сервер недоступен: внятная ошибка и «Повторить» ---
    harness.detach();
    await reload();
    state = await panel.until((s) => s.title === "Не удалось загрузить заметки", "ошибка загрузки");
    assert.deepEqual(state.emptyButtons, ["Повторить"]);
    assert.deepEqual(state.emptyIcons, ["retry"]);
    await panel.stubClipboard();
    harness.attach(server.client);
    await panel.clickEmptyButton("Повторить");
    await panel.until((s) => s.count === "2 заметки", "восстановление после «Повторить»");

    // --- тёмная тема и скриншоты ---
    await shot(page, "panel-2-light.png");
    assert.deepEqual((await log()).sent, [], "за весь сценарий панель ни разу не отправила сообщение в чат");
    assert.deepEqual(errors, [], "ошибок в консоли панели нет");
    await page.close();

    const dark = await openPanel(browser, `${harness.url}?theme=dark`);
    const darkPanel = panelHelpers(dark.page, panelFrame(dark.page));
    await darkPanel.until((s) => s.count === "2 заметки", "тёмная тема");
    assert.equal(await darkPanel.theme(), "dark");
    assert.equal(await darkPanel.bg(), "rgb(30, 31, 34)", "тёмная тема меняет фон панели");
    assert.equal((await darkPanel.state()).iconsDrawn, true);
    await shot(dark.page, "panel-3-dark.png");
    assert.deepEqual(dark.errors, []);
    await dark.page.close();

    // --- узкая панель: подписи сворачиваются до значков, действия остаются в ряд ---
    const NARROW_WIDTHS = [
      [420, ["Скопировать", "Передать в чат", "Удалить"]],
      [380, ["Скопировать", "Передать в чат"]],
      [300, ["Передать в чат"]],
      [260, ["Передать в чат"]],
    ];
    for (const [width, labels] of NARROW_WIDTHS) {
      const narrow = await openPanel(browser, `${harness.url}?w=${width}`);
      const narrowPanel = panelHelpers(narrow.page, panelFrame(narrow.page));
      await narrowPanel.until((s) => s.count === "2 заметки", `панель шириной ${width}`);
      const seen = await narrowPanel.state();
      assert.deepEqual(seen.cards.map((card) => card.shownLabels), seen.cards.map(() => labels), `ширина ${width}: видимые подписи`);
      assert.ok(seen.cards.every((card) => card.oneRow), `ширина ${width}: действия в один ряд`);
      assert.equal(seen.iconsDrawn, true);
      await shot(narrow.page, `panel-4-narrow-${width}.png`);
      assert.deepEqual(narrow.errors, []);
      await narrow.page.close();
    }

    // Подтверждение удаления в узкой панели — тоже в ряд, «Отмена» без подписи.
    const narrow = await openPanel(browser, `${harness.url}?w=300`);
    const narrowPanel = panelHelpers(narrow.page, panelFrame(narrow.page));
    await narrowPanel.until((s) => s.count === "2 заметки", `панель шириной 300`);
    await narrowPanel.clickCardButton(0, "Удалить");
    const confirming = await narrowPanel.until((s) => s.cards[0].confirming, "подтверждение в узкой панели");
    assert.equal(confirming.cards[0].oneRow, true, "подтверждение в один ряд");
    assert.deepEqual(confirming.cards[0].shownLabels, ["Да, удалить"]);
    await shot(narrow.page, "panel-5-narrow-confirm.png");
    assert.deepEqual(narrow.errors, []);
    await narrow.page.close();
  } finally {
    await browser.close();
    harness.detach();
    await server.stop();
    await harness.stop();
  }
});
