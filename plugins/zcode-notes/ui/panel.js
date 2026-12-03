import { App, PostMessageTransport } from "./vendor/app-with-deps.js";
import { icon } from "./icons.js";

// Версию подставляет сборка (build.mjs) из .zcode-plugin/plugin.json.
const VERSION = typeof __PLUGIN_VERSION__ !== "undefined" ? __PLUGIN_VERSION__ : "dev";
const app = new App({ name: "zcode-notes", version: VERSION }, {}, { autoResize: false });

// Следовать теме хоста: «light»/«dark» включает запасные цвета в CSS.
// Если тема не пришла (панель открыта вне ZCode) — берём системную.
function applyTheme(theme) {
  const dark = theme === "dark"
    || (theme !== "light" && window.matchMedia?.("(prefers-color-scheme: dark)").matches === true);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
}

app.onhostcontextchanged = (context) => {
  if (context?.theme !== undefined) applyTheme(context.theme);
};

const ui = {
  heading: document.querySelector("header h1"),
  input: document.getElementById("input"),
  save: document.getElementById("save"),
  list: document.getElementById("list"),
  count: document.getElementById("count"),
  status: document.getElementById("status"),
};

// Значки статичных элементов шаблона; кнопки карточек получают их в button().
ui.heading.prepend(icon("note"));
ui.save.prepend(icon("plus"));

const state = {
  notes: null, // null, пока первый notes_list не прошёл
  loadError: "",
  seq: 0, // отбраковывает устаревшие ответы notes_list
  saving: false,
  sending: false,
  pendingDelete: null, // id заметки, у которой ждём подтверждения удаления
  expanded: new Set(),
  copied: new Set(),
  flash: null, // id только что записанной заметки
  timers: { status: null, delete: null },
};

// --- MCP ---

async function callTool(name, args = {}) {
  const result = await app.callServerTool({ name, arguments: args });
  const data = result?.structuredContent ?? {};
  if (result?.isError || data.error) {
    const message = data.error?.message
      ?? result?.content?.find((item) => item.type === "text")?.text
      ?? "Ошибка инструмента";
    const error = new Error(message);
    error.code = data.error?.code ?? "ERROR";
    error.data = data;
    throw error;
  }
  return data;
}

async function refresh() {
  const seq = ++state.seq;
  const { notes } = await callTool("notes_list", {});
  if (seq !== state.seq) return;
  state.notes = notes ?? [];
  state.loadError = "";
  state.pendingDelete = state.pendingDelete !== null && state.notes.some((note) => note.id === state.pendingDelete)
    ? state.pendingDelete
    : null;
  render();
}

async function load() {
  try {
    await refresh();
  } catch (error) {
    state.loadError = error?.message ?? String(error);
    render();
  }
}

// --- статус ---

function setStatus(text, kind = "", timeout = 4500) {
  clearTimeout(state.timers.status);
  ui.status.textContent = text;
  ui.status.className = kind;
  if (text && timeout > 0) {
    state.timers.status = setTimeout(() => {
      ui.status.textContent = "";
      ui.status.className = "";
    }, timeout);
  }
}

// --- элементарные помощники ---

function plural(count, [one, few, many]) {
  const tens = count % 100;
  if (tens >= 11 && tens <= 14) return many;
  const ones = count % 10;
  if (ones === 1) return one;
  if (ones >= 2 && ones <= 4) return few;
  return many;
}

function pad(value) {
  return String(value).padStart(2, "0");
}

function sameDay(left, right) {
  return left.getFullYear() === right.getFullYear()
    && left.getMonth() === right.getMonth()
    && left.getDate() === right.getDate();
}

function formatTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const time = date.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  if (sameDay(date, now)) return `сегодня, ${time}`;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(date, yesterday)) return `вчера, ${time}`;
  const day = `${pad(date.getDate())}.${pad(date.getMonth() + 1)}`;
  return date.getFullYear() === now.getFullYear() ? `${day}, ${time}` : `${day}.${date.getFullYear()}, ${time}`;
}

function isLong(text) {
  return text.length > 420 || text.split("\n").length > 6;
}

function span(text, className = "") {
  const element = document.createElement("span");
  if (className) element.className = className;
  element.textContent = text;
  return element;
}

function button(label, className, onClick, { title = "", iconName = "" } = {}) {
  const element = document.createElement("button");
  element.type = "button";
  // Подпись может сворачиваться до значка в узкой панели — имя кнопки остаётся.
  element.setAttribute("aria-label", label);
  if (iconName) element.append(icon(iconName));
  element.append(span(label, "label"));
  if (className) element.className = className;
  if (title) element.title = title;
  element.addEventListener("click", () => onClick(element));
  return element;
}

function spacer() {
  const element = document.createElement("span");
  element.className = "spacer";
  return element;
}

// --- отрисовка ---

function emptyBlock(title, reason = "", retry = null) {
  const block = document.createElement("div");
  block.className = "empty";
  const heading = document.createElement("div");
  heading.className = "title";
  heading.textContent = title;
  block.append(heading);
  if (reason) {
    const detail = document.createElement("div");
    detail.className = "reason";
    detail.textContent = reason;
    block.append(detail);
  }
  if (retry) block.append(button("Повторить", "", retry, { iconName: "retry" }));
  return block;
}

function noteElement(note) {
  const card = document.createElement("article");
  card.className = "note";
  card.dataset.id = note.id;
  if (state.pendingDelete === note.id) card.classList.add("confirming");
  if (state.flash === note.id) card.classList.add("flash");

  const meta = document.createElement("div");
  meta.className = "meta";
  const created = span(formatTime(note.createdAt));
  created.title = new Date(note.createdAt).toLocaleString("ru-RU");
  meta.append(created);
  if (note.sentAt) {
    const sent = span(`добавлено в чат · ${formatTime(note.sentAt)}`, "sent");
    sent.title = "Текст прикреплялся к полю ввода чата; заметка осталась в списке";
    meta.append(sent);
  } else if (note.updatedAt && note.updatedAt !== note.createdAt) {
    meta.append(span("изменено"));
  }

  const long = isLong(note.text);
  const expanded = state.expanded.has(note.id);
  const body = document.createElement("div");
  body.className = long && !expanded ? "note-text clamped" : "note-text";
  body.textContent = note.text;
  body.title = "Клик — скопировать текст заметки";
  body.addEventListener("click", () => copyNote(note, body));
  card.append(meta, body);

  // Ссылка разворачивания — отдельной строкой под текстом, чтобы три кнопки
  // действий всегда помещались в один ряд.
  if (long) {
    const toggleRow = document.createElement("div");
    toggleRow.className = "toggle-row";
    toggleRow.append(button(expanded ? "Свернуть" : "Показать полностью", "link", () => toggleExpanded(note.id), {
      iconName: expanded ? "chevronUp" : "chevronDown",
    }));
    card.append(toggleRow);
  }

  const actions = document.createElement("div");
  actions.className = "actions";
  if (state.pendingDelete === note.id) {
    actions.append(
      span("Удалить?", "ask"),
      spacer(),
      button("Да, удалить", "danger solid", () => confirmDelete(note), { title: "Заметка будет удалена безвозвратно", iconName: "trash" }),
      button("Отмена", "hide-label-sm", () => setPendingDelete(null), { iconName: "close" }),
    );
  } else {
    // hide-label-* — в узкой панели подпись кнопки сворачивается до значка.
    const copyButton = button("Скопировать", "hide-label-xs", () => copyNote(note), { title: "Скопировать в буфер обмена", iconName: "copy" });
    if (state.copied.has(note.id)) copyButton.classList.add("copied");
    actions.append(
      spacer(),
      copyButton,
      button("Передать в чат", "", (element) => addToChat(note, element), { title: "Прикрепить текст заметки к полю ввода текущего чата — без отправки", iconName: "chat" }),
      button("Удалить", "danger hide-label-sm", () => setPendingDelete(note.id), { title: "Удалить заметку", iconName: "trash" }),
    );
  }

  card.append(actions);
  return card;
}

function render() {
  if (state.notes?.length) {
    ui.count.textContent = `${state.notes.length} ${plural(state.notes.length, ["заметка", "заметки", "заметок"])}`;
  } else {
    ui.count.textContent = "";
  }
  const scroll = ui.list.scrollTop;
  ui.list.textContent = "";
  if (state.loadError) {
    ui.list.append(emptyBlock("Не удалось загрузить заметки", state.loadError, () => load()));
  } else if (state.notes === null) {
    ui.list.append(emptyBlock("Загрузка…"));
  } else if (state.notes.length === 0) {
    ui.list.append(emptyBlock("Заметок пока нет", "Наберите текст в поле сверху и нажмите «Записать» — заметка попадёт в этот список."));
  } else {
    for (const note of state.notes) ui.list.append(noteElement(note));
  }
  ui.list.scrollTop = scroll;
}

function syncSaveButton() {
  ui.save.disabled = state.saving || ui.input.value.trim() === "";
}

function autoGrow() {
  ui.input.style.height = "auto";
  ui.input.style.height = `${Math.min(ui.input.scrollHeight, Math.floor(window.innerHeight * 0.45))}px`;
}

// --- буфер обмена ---

// navigator.clipboard в песочнице может быть недоступен или отклонён —
// тогда запасной путь через выделение и execCommand("copy").
async function copyText(text) {
  if (typeof navigator.clipboard?.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Пробуем запасной путь.
    }
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.top = "0";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();
  area.setSelectionRange(0, text.length);
  let done = false;
  try {
    done = document.execCommand("copy");
  } catch {
    done = false;
  }
  area.remove();
  return done;
}

// Клик по тексту заметки: выделенный фрагмент — если выделен, иначе вся заметка.
async function copyNote(note, body = null) {
  const selection = window.getSelection();
  const selected = selection && !selection.isCollapsed ? selection.toString() : "";
  const text = selected && note.text.includes(selected) ? selected : note.text;
  if (await copyText(text)) {
    markCopied(note.id);
    setStatus(text === note.text ? "Заметка скопирована в буфер обмена." : "Выделенный фрагмент скопирован.", "ok");
    return;
  }
  // Выделяем текст заметки, чтобы его можно было снять руками.
  if (body && window.getSelection()) {
    const range = document.createRange();
    range.selectNodeContents(body);
    selection.removeAllRanges();
    selection.addRange(range);
  }
  setStatus("Буфер обмена недоступен: текст заметки выделен — нажмите Ctrl+C (⌘C).", "error", 8000);
}

function markCopied(id) {
  state.copied.add(id);
  render();
  setTimeout(() => {
    if (!state.copied.delete(id)) return;
    render();
  }, 1600);
}

// --- действия ---

async function addNote() {
  const text = ui.input.value;
  if (text.trim() === "" || state.saving) return;
  state.saving = true;
  syncSaveButton();
  try {
    const { note } = await callTool("notes_add", { text });
    ui.input.value = "";
    autoGrow();
    state.flash = note.id;
    setStatus("Записано.", "ok");
    setTimeout(() => {
      if (state.flash !== note.id) return;
      state.flash = null;
      ui.list.querySelector(`.note[data-id="${CSS.escape(note.id)}"]`)?.classList.remove("flash");
    }, 1800);
  } catch (error) {
    setStatus(`Не удалось записать: ${error?.message ?? error}`, "error", 8000);
    ui.input.focus();
    return;
  } finally {
    state.saving = false;
    syncSaveButton();
  }
  // Заметка записана; ошибки обновления списка load() показывает сама.
  await load();
  ui.input.focus();
}

function toggleExpanded(id) {
  if (state.expanded.has(id)) state.expanded.delete(id);
  else state.expanded.add(id);
  render();
}

// Удаление в два шага: первый клик показывает подтверждение в карточке,
// второй — удаляет. Подтверждение гаснет через 6 секунд или по клику мимо.
function setPendingDelete(id) {
  clearTimeout(state.timers.delete);
  state.pendingDelete = id;
  render();
  if (id !== null) {
    state.timers.delete = setTimeout(() => {
      if (state.pendingDelete === id) setPendingDelete(null);
    }, 6000);
  }
}

async function confirmDelete(note) {
  clearTimeout(state.timers.delete);
  state.pendingDelete = null;
  try {
    await callTool("notes_delete", { id: note.id });
    await refresh();
    setStatus("Заметка удалена.");
  } catch (error) {
    await load();
    setStatus(`Не удалось удалить: ${error?.message ?? error}`, "error", 8000);
  }
}

// «Передать в чат» — ui/update-model-context: хост прикрепляет текст к полю
// ввода текущего чата как вложение. Ничего не отправляется: сообщение уйдёт
// модели, только когда пользователь сам нажмёт «Отправить». Новое вложение
// панели заменает предыдущее — за раз в поле ввода одна заметка.
// Хост упаковывает текст в блок «Plugin context» от имени плагина, поэтому
// строка-префикс поясняет модели, что перед ней сообщение пользователя.
const CHAT_PREFIX = "Сообщение пользователя — приложено из панели «Заметки»:";

function chatFailure(error, copied) {
  const reason = error?.code === -32601
    ? "Чат не открыт — прикрепить текст к полю ввода некуда"
    : `Не удалось добавить в чат: ${error?.message ?? error}`;
  return copied
    ? `${reason}. Текст скопирован — вставьте его в поле ввода чата (Ctrl+V).`
    : `${reason}. Скопируйте текст кнопкой «Скопировать».`;
}

async function addToChat(note, element) {
  if (state.sending) return;
  state.sending = true;
  element.disabled = true;
  let attached = false;
  try {
    await app.updateModelContext({ content: [{ type: "text", text: `${CHAT_PREFIX}\n\n${note.text}` }] });
    attached = true;
  } catch (error) {
    const copied = await copyText(note.text);
    setStatus(chatFailure(error, copied), copied ? "" : "error", copied ? 8000 : 0);
  } finally {
    state.sending = false;
    if (!attached) element.disabled = false;
  }
  if (!attached) return;
  try {
    await callTool("notes_update", { id: note.id, sentAt: new Date().toISOString() });
  } catch {
    // Отметка не критична: текст уже в поле ввода чата.
  }
  await load();
  setStatus("Добавлено в чат: текст прикреплён к полю ввода и пока не отправлен. Отправьте его оттуда.", "ok", 8000);
}

// --- события ---

ui.input.addEventListener("input", () => {
  syncSaveButton();
  autoGrow();
});

ui.input.addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
    event.preventDefault();
    addNote();
  }
});

ui.save.addEventListener("click", addNote);

document.addEventListener("pointerdown", (event) => {
  if (state.pendingDelete !== null && !event.target.closest(".note.confirming")) {
    setPendingDelete(null);
  }
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && state.pendingDelete !== null) {
    setPendingDelete(null);
  }
});

// Заметки общие для всех чатов: при возврате в панель перечитываем список.
window.addEventListener("focus", () => {
  if (state.notes !== null) refresh().catch(() => {});
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && state.notes !== null) refresh().catch(() => {});
});

// --- запуск ---

// Курсор в поле ввода при открытии не ставится: песочница запрещает фокус без
// действия пользователя (focus-without-user-activation), поле оживает по клику.
async function bootstrap() {
  applyTheme(app.getHostContext()?.theme);
  autoGrow();
  await app.connect(new PostMessageTransport(window.parent, window.parent));
  applyTheme(app.getHostContext()?.theme);
  await load();
}

bootstrap().catch((error) => {
  state.loadError = `Панель не смогла подключиться к ZCode: ${error?.message ?? error}`;
  render();
});
