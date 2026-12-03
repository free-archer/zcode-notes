// Стенд панели: HTTP-сервер с страницей-имитацией хоста, мост к MCP-серверу
// и помощники, которые управляют панелью в настоящем Chrome.

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { SERVER_DIR, UI_DIR } from "../helpers.mjs";

export const HARNESS = path.join(SERVER_DIR, "test", "harness", "host.html");
const PANEL = path.join(UI_DIR, "panel.html");

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

export function fileType(file) {
  if (file.endsWith(".html")) return "text/html; charset=utf-8";
  if (file.endsWith(".js")) return "text/javascript; charset=utf-8";
  return "application/octet-stream";
}

// HTTP-сервер стенда: страница хоста, панель и мост /rpc → MCP-сервер.
export async function startHarness() {
  let current = null;
  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://127.0.0.1");
      if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/panel.html")) {
        const file = url.pathname === "/" ? HARNESS : PANEL;
        response.writeHead(200, { "content-type": fileType(file), "cache-control": "no-store" });
        response.end(fs.readFileSync(file));
        return;
      }
      if (request.method === "GET" && url.pathname === "/favicon.ico") {
        response.writeHead(204);
        response.end();
        return;
      }
      if (request.method === "POST" && url.pathname === "/rpc") {
        const params = JSON.parse(await readBody(request));
        response.writeHead(200, { "content-type": "application/json" });
        if (!current) {
          response.end(JSON.stringify({ error: { code: -32603, message: "MCP server is not running" } }));
          return;
        }
        try {
          const result = await current.client.request({ method: "tools/call", params }, CallToolResultSchema);
          response.end(JSON.stringify({ result }));
        } catch (error) {
          response.end(JSON.stringify({ error: { code: error.code ?? -32603, message: error.message } }));
        }
        return;
      }
      response.writeHead(404);
      response.end("not found");
    } catch (error) {
      response.writeHead(500);
      response.end(String(error));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    attach(client) {
      current = { client };
    },
    detach() {
      current = null;
    },
    stop: () => new Promise((resolve) => server.close(resolve)),
  };
}

export async function trustedClick(handlePromise) {
  const handle = await handlePromise;
  try {
    await handle.asElement().click();
  } finally {
    await handle.dispose();
  }
}

export function panelHelpers(page, frame) {
  const state = () => frame.evaluate(() => ({
    title: document.querySelector(".empty .title")?.textContent ?? null,
    emptyButtons: [...document.querySelectorAll(".empty button")].map((element) => element.textContent),
    count: document.getElementById("count").textContent,
    status: document.getElementById("status").textContent,
    statusKind: document.getElementById("status").className,
    input: document.getElementById("input").value,
    saveDisabled: document.getElementById("save").disabled,
    selection: window.getSelection().toString(),
    // Значки: имя по data-icon у статичных элементов, у всех — нарисованная геометрия.
    headingIcon: document.querySelector("header h1 svg.icon")?.dataset.icon ?? null,
    saveIcon: document.getElementById("save").querySelector("svg.icon")?.dataset.icon ?? null,
    iconsDrawn: [...document.querySelectorAll("svg.icon")].every((element) => element.childElementCount > 0 && element.getBBox().width > 0 && element.getBBox().height > 0),
    emptyIcons: [...document.querySelectorAll(".empty button svg.icon")].map((element) => element.dataset.icon),
    cards: [...document.querySelectorAll(".note")].map((card) => ({
      id: card.dataset.id,
      text: card.querySelector(".note-text").textContent,
      clamped: card.querySelector(".note-text").classList.contains("clamped"),
      meta: card.querySelector(".meta").textContent,
      buttons: [...card.querySelectorAll("button")].map((element) => element.textContent),
      icons: [...card.querySelectorAll("button")].map((element) => element.querySelector("svg.icon")?.dataset.icon ?? null),
      disabled: [...card.querySelectorAll("button")].map((element) => element.disabled),
      copied: Boolean(card.querySelector(".copied")),
      confirming: card.classList.contains("confirming"),
      // Подписи кнопок действий, которые видны (не свёрнуты до значка).
      shownLabels: [...card.querySelectorAll(".actions .label")].filter((element) => element.getClientRects().length > 0).map((element) => element.textContent),
      // Все кнопки действий на одной строке (у кнопки без подписи другая высота,
      // поэтому сравниваются вертикальные центры).
      oneRow: new Set([...card.querySelectorAll(".actions button")].map((element) => {
        const { top, height } = element.getBoundingClientRect();
        return Math.round(top + height / 2);
      })).size === 1,
    })),
  }));

  return {
    state,
    async until(predicate, label, timeout = 6000) {
      const started = Date.now();
      let last = null;
      while (Date.now() - started < timeout) {
        last = await state();
        if (predicate(last)) return last;
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      assert.fail(`таймаут ожидания: ${label}\nпоследнее состояние: ${JSON.stringify(last, null, 2)}`);
    },
    type: (text) => frame.evaluate((value) => {
      const element = document.getElementById("input");
      element.focus();
      element.value = value;
      element.dispatchEvent(new Event("input", { bubbles: true }));
    }, text),
    // Дальше — настоящие клики мышью (через CDP): у панели появляется
    // «действие пользователя», без которого песочница запрещает фокус.
    element: (index, label) => frame.evaluateHandle((at, text) => {
      const card = document.querySelectorAll(".note")[at];
      const node = text === null
        ? card.querySelector(".note-text")
        : [...card.querySelectorAll("button")].find((element) => element.textContent === text);
      if (!node) throw new Error(`в карточке ${at} нет «${text ?? "текста"}»`);
      return node;
    }, index, label),
    input: () => frame.evaluateHandle(() => document.getElementById("input")),
    async ctrlEnter() {
      await trustedClick(this.input());
      await page.keyboard.down("Control");
      await page.keyboard.press("Enter");
      await page.keyboard.up("Control");
    },
    async clickSave() {
      await trustedClick(this.input());
      await trustedClick(frame.evaluateHandle(() => document.getElementById("save")));
    },
    async clickCardButton(index, label) {
      await trustedClick(this.element(index, label));
    },
    async clickCardText(index) {
      await trustedClick(this.element(index, null));
    },
    async clickEmptyButton(label) {
      await trustedClick(frame.evaluateHandle((text) => {
        const button = [...document.querySelectorAll(".empty button")].find((element) => element.textContent === text);
        if (!button) throw new Error(`нет кнопки «${text}»`);
        return button;
      }, label));
    },
    // Клик по полю ввода — это и «клик мимо» карточки.
    async clickOutside() {
      await trustedClick(this.input());
    },
    // Подменяет буфер обмена. clipboard: ok — пишет в __copied, reject —
    // отказывает (как песочница без разрешения), absent — navigator.clipboard
    // нет. exec=false — запасной execCommand("copy") тоже не срабатывает.
    async stubClipboard({ clipboard = "ok", exec = true } = {}) {
      await frame.evaluate(({ kind, execOk }) => {
        window.__copied = [];
        window.__exec = [];
        document.execCommand = (command) => {
          window.__exec.push(command);
          return execOk;
        };
        if (kind === "absent") {
          Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
          return;
        }
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            writeText: async (text) => {
              if (kind === "reject") throw new DOMException("Denied", "NotAllowedError");
              window.__copied.push(text);
            },
          },
        });
      }, { kind: clipboard, execOk: exec });
    },
    copied: () => frame.evaluate(() => window.__copied),
    exec: () => frame.evaluate(() => window.__exec),
    clearSelection: () => frame.evaluate(() => window.getSelection().removeAllRanges()),
    theme: () => frame.evaluate(() => document.documentElement.dataset.theme),
    bg: () => frame.evaluate(() => getComputedStyle(document.body).backgroundColor),
  };
}

export async function openPanel(browser, url) {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await page.setViewport({ width: 460, height: 740 });
  await page.goto(url, { waitUntil: "load" });
  await page.waitForFunction(() => window.appReady === true, { timeout: 20000 });
  assert.ok(panelFrame(page), "фрейм панели создан");
  return { page, errors, log: () => page.evaluate(() => window.hostLog), mode: (value) => page.evaluate((m) => { window.hostMode = m; }, value) };
}

export function panelFrame(page) {
  return page.frames().find((item) => item !== page.mainFrame());
}
