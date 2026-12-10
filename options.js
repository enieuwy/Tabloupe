const DEFAULT_FOCUS_ORDER = [
  "com.apple.focus.work",
  "com.apple.focus.personal-time",
  "com.apple.donotdisturb.mode.default",
  "com.apple.sleep.sleep-mode",
  "com.apple.donotdisturb.mode.graduationcapfill",
  "com.apple.focus.reduce-interruptions",
];

const DEFAULT_TAB_SEARCH_SHORTCUT = Object.freeze({ ctrl: true, alt: false, shift: false, meta: false, key: "s" });
const IS_MAC = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform || navigator.userAgent || "");
const LENS_COLOR_PALETTE = Object.freeze([
  "#0060df",
  "#00a7e0",
  "#12bc00",
  "#ff9400",
  "#d70022",
  "#b5007f",
  "#7c5cff",
  "#d7b600",
]);

// Default AI grouping system prompt. MUST stay identical to GROUPING_SYSTEM_PROMPT
// in background.js so a field equal to the default can be stored as an empty
// override (which then tracks future default changes).
const DEFAULT_GROUPING_PROMPT =
  "You organize a user's open browser tabs into a small number of topic groups. " +
  "Group tabs that share a project, task, or subject. Prefer " +
  "two to six groups. Every tab index belongs to exactly one group. Topic labels must be short " +
  '(1-4 words). Respond with ONLY a JSON object of the form ' +
  '{"groups":[{"topic":"...","tabIndices":[0,1]}]} and nothing else.';

const STORAGE_KEYS = [
  "lenses",
  "activeView",
  "lastActivation",
  "legacyFocusMappingsBackup",
  "seenFocusIds",
  "lastFocusSeen",
  "lastAction",
  "groupTitles",
  "unmappedFocusId",
  "missingGroup",
  "emptyGroup",
  "expandedGroups",
  "collapsedGroups",
  "updateFailures",
  "connectionState",
  "lastError",
  "tabSearchShortcut",
  "aiProvider",
  "aiGroupingPrompt",
  "lastProviderCheck",
  "focusCatalog",
  "lensSchedules",
  "focusSessionHistory",
  "automationFallback",
  "discardCollapsedTabs",
  "syncLenses",
  "syncLastError",
  "busToken",
  "busPairingStatus",
];

const state = {
  windowId: undefined,
  lenses: [],
  activeView: { kind: "all" },
  historyActiveView: { kind: "all" },
  lastActivation: null,
  legacyFocusMappingsBackup: null,
  seenFocusIds: {},
  lastFocusSeen: null,
  lastAction: null,
  groupTitles: [],
  firefoxGroupTitles: [],
  firefoxGroupTitleCounts: {},
  currentGroups: [],
  containers: [],
  containerNames: [],
  unmappedFocusId: null,
  missingGroup: null,
  emptyGroup: null,
  expandedGroups: [],
  collapsedGroups: [],
  updateFailures: [],
  connectionState: "disconnected",
  lastError: null,
  tabSearchShortcut: { ...DEFAULT_TAB_SEARCH_SHORTCUT },
  aiProvider: { kind: "foundation" },
  aiGroupingPrompt: "",
  lastProviderCheck: null,
  focusCatalog: {},
  lensSchedules: [],
  focusSessionHistory: [],
  automationFallback: { kind: "all" },
  discardCollapsedTabs: false,
  syncLenses: false,
  syncLastError: "",
  busToken: "",
  busPairingStatus: "",
  commandShortcuts: {},
};

let recordingCommand = null;
let recordingButton = null;
let activeAdderId = null;
let activeFocusPickerId = null;
let pendingNameEditId = null;
let openIconEditorId = null;
let dragState = null;
let rowDragState = null;
let statusUndoTimer = null;
const expandedLensRows = new Set();
const untouchedDefaultLensIds = new Set();
const userNamedLensIds = new Set();
const snapshotSummaries = new Map();
const snapshotActions = new Map();
const SELECTOR_TYPES = new Set(["title", "glob", "container", "color", "regex", "urlHost"]);
const GROUP_COLORS = ["blue", "cyan", "green", "orange", "pink", "purple", "red", "yellow", "grey"];

function selectorValidationError(type, value) {
  if (!SELECTOR_TYPES.has(type)) return "Choose a selector type.";
  if (!value && type !== "title") return "Enter a selector value.";
  if (type === "color" && !GROUP_COLORS.includes(value.toLowerCase())) {
    return `Choose a group color: ${GROUP_COLORS.join(", ")}.`;
  }
  if (type === "urlHost") {
    if (/[\/\\:@?#\s]/.test(value)) return "Enter a hostname without a URL path, port, or wildcard.";
    try {
      const url = new URL(`https://${value}`);
      if (url.hostname.toLowerCase() !== value.toLowerCase() || url.port || url.username || url.password) {
        return "Enter an exact hostname, without a URL path, port, or wildcard.";
      }
    } catch (error) {
      return "Enter an exact hostname, such as github.com.";
    }
  }
  if (type === "regex") {
    if (value.length > 128) return "Limit the regular expression to 128 characters.";
    // Keep the same restricted grammar as the background. At most one .*
    // prevents multiple unbounded scans; other quantifiers are not supported.
    let wildcard = false;
    let inClass = false;
    for (let i = 0; i < value.length; i += 1) {
      const char = value[i];
      if (char === "\\") {
        const escaped = value[++i];
        if (!escaped || !/^[dDsSwWbB\\.^$[\]{}()*+?|/-]$/.test(escaped)) return "Unsupported regular expression escape.";
        continue;
      }
      if (char === "[" && !inClass) { inClass = true; continue; }
      if (char === "]" && inClass) { inClass = false; continue; }
      if (inClass) continue;
      if (char === "." && value[i + 1] === "*") {
        if (wildcard) return "Use at most one .*; other repetition is not supported.";
        wildcard = true;
        i += 1;
      } else if ("(){}|*+?".includes(char)) {
        return "Use literals, character classes, anchors, or one .* only.";
      }
    }
    if (inClass) return "Close the character class with ].";
    try { new RegExp(value); } catch (error) { return "Enter a valid regular expression."; }
  }
  return "";
}
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function isGlobPattern(entry) {
  return /[*?]/.test(entry);
}

function normalizeSelector(value) {
  if (!isRecord(value)) {
    return null;
  }
  const type = SELECTOR_TYPES.has(value.type) ? value.type : null;
  let selectorValue = typeof value.value === "string" ? value.value.trim() : "";
  if (!type || typeof value.value !== "string" || selectorValidationError(type, selectorValue)) return null;
  if (type === "color" || type === "urlHost") selectorValue = selectorValue.toLowerCase();
  return { type, value: selectorValue };
}

function normalizeSelectors(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = new Set();
  const selectors = [];
  for (const item of value) {
    const selector = normalizeSelector(item);
    if (!selector) continue;
    const key = `${selector.type}:${selector.value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    selectors.push(selector);
  }
  return selectors;
}

function normalizeLens(value) {
  if (!isRecord(value) || typeof value.id !== "string" || value.id.length === 0) {
    return null;
  }
  return {
    id: value.id,
    name: typeof value.name === "string" && value.name.trim() ? value.name.trim() : "Untitled lens",
    icon: typeof value.icon === "string" && value.icon.trim() ? value.icon.trim() : "target",
    color: typeof value.color === "string" && value.color.trim() ? value.color.trim() : null,
    groupSelectors: normalizeSelectors(value.groupSelectors),
    triggers: {
      appleFocusIds: isRecord(value.triggers) ? normalizeStringArray(value.triggers.appleFocusIds) : [],
      calendarPatterns: isRecord(value.triggers) ? normalizePatternArray(value.triggers.calendarPatterns) : [],
    },
    createdAt: typeof value.createdAt === "number" ? value.createdAt : Date.now(),
    updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : Date.now(),
    migratedFrom: isRecord(value.migratedFrom) ? value.migratedFrom : undefined,
  };
}

function normalizeLenses(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.map(normalizeLens).filter(Boolean);
}

function normalizeLensSchedules(value) {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).map((schedule) => ({
    lensId: typeof schedule.lensId === "string" ? schedule.lensId : "",
    enabled: schedule.enabled === true,
    days: Array.isArray(schedule.days)
      ? [...new Set(schedule.days.filter((day) => Number.isInteger(day) && day >= 0 && day <= 6))]
      : [],
    start: typeof schedule.start === "string" && /^\d{2}:\d{2}$/.test(schedule.start) ? schedule.start : "09:00",
    end: typeof schedule.end === "string" && /^\d{2}:\d{2}$/.test(schedule.end) ? schedule.end : "17:00",
  })).filter((schedule) => schedule.lensId);
}

function normalizeFocusSessionHistory(value) {
  return Array.isArray(value) ? value.filter(isRecord).map((entry) => ({
    view: isRecord(entry.view) ? entry.view : { kind: "all" },
    trigger: typeof entry.trigger === "string" ? entry.trigger : "manual",
    startedAt: typeof entry.startedAt === "number" ? entry.startedAt : null,
    endedAt: typeof entry.endedAt === "number" ? entry.endedAt : null,
    expandedGroups: normalizeStringArray(entry.expandedGroups),
    collapsedGroups: normalizeStringArray(entry.collapsedGroups),
  })).filter((entry) => Number.isFinite(entry.startedAt) && Number.isFinite(entry.endedAt) && entry.endedAt >= entry.startedAt) : [];
}

function normalizeSeen(value) {
  const output = {};
  if (Array.isArray(value)) {
    for (const id of value) {
      if (typeof id === "string" && id) {
        output[id] = { firstSeen: null, lastSeen: null };
      }
    }
    return output;
  }
  if (!isRecord(value)) {
    return output;
  }

  for (const [key, entry] of Object.entries(value)) {
    if (typeof key === "string" && isRecord(entry)) {
      output[key] = {
        firstSeen: typeof entry.firstSeen === "number" ? entry.firstSeen : null,
        lastSeen: typeof entry.lastSeen === "number" ? entry.lastSeen : null,
      };
    }
  }
  return output;
}

function normalizeCurrentGroups(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((group) => isRecord(group) && typeof group.title === "string")
    .map((group) => ({
      title: group.title,
      color: typeof group.color === "string" ? group.color : null,
      urlHosts: Array.isArray(group.urlHosts) ? normalizeStringArray(group.urlHosts) : null,
      savedIn: Array.isArray(group.savedIn) ? normalizeStringArray(group.savedIn) : null,
      active: Boolean(group.active),
    }));
}

function normalizeStringArray(value) {
  return Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : [];
}
function normalizePatternArray(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = new Set();
  const result = [];
  for (const entry of value) {
    const pattern = typeof entry === "string" ? entry.trim() : "";
    if (!pattern || seen.has(pattern)) {
      continue;
    }
    seen.add(pattern);
    result.push(pattern);
  }
  return result;
}


function normalizeLastError(value) {
  if (
    isRecord(value) &&
    typeof value.code === "string" &&
    typeof value.message === "string" &&
    typeof value.at === "number" &&
    value.source === "ai"
  ) {
    return {
      code: value.code,
      message: value.message,
      at: value.at,
      source: "ai",
    };
  }
  return null;
}

function normalizeShortcut(value) {
  if (value === null) return null;
  if (!isRecord(value) || typeof value.key !== "string" || value.key.length === 0) {
    return { ...DEFAULT_TAB_SEARCH_SHORTCUT };
  }
  return {
    ctrl: Boolean(value.ctrl),
    alt: Boolean(value.alt),
    shift: Boolean(value.shift),
    meta: Boolean(value.meta),
    key: value.key.length === 1 ? value.key.toLowerCase() : value.key,
  };
}

function formatShortcut(shortcut) {
  if (!shortcut) return "Disabled";
  const parts = [];
  if (shortcut.ctrl) parts.push("Ctrl");
  if (shortcut.meta) parts.push(IS_MAC ? "Cmd" : "Meta");
  if (shortcut.alt) parts.push(IS_MAC ? "Option" : "Alt");
  if (shortcut.shift) parts.push("Shift");
  parts.push(shortcut.key.length === 1 ? shortcut.key.toUpperCase() : shortcut.key);
  return parts.join(" + ");
}

// Named non-character keys the WebExtensions commands API accepts as the final
// key of a shortcut. event.key -> commands token.
const COMMAND_KEY_MAP = Object.freeze({
  " ": "Space",
  ",": "Comma",
  ".": "Period",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  Insert: "Insert",
  Delete: "Delete",
});

// Pure map from a recorded combo ({ctrl,alt,shift,meta,key}) to the string the
// WebExtensions commands API expects (e.g. "Ctrl+Shift+K"). Returns null when
// the combo is not a valid command shortcut (Shift-only, unmapped key, etc.).
// Modifier mapping: macOS meta(Command)->"Ctrl", ctrl->"MacCtrl"; elsewhere
// ctrl->"Ctrl". alt->"Alt", shift->"Shift" on both. F-keys need no modifier.
// API writes accept F1-F12; about:addons also accepts F13-F19, which
// extendedFunctionKeys allows for comparing against browser bindings.
function shortcutToCommandFormat(combo, isMac, { extendedFunctionKeys = false } = {}) {
  if (!combo || typeof combo.key !== "string" || combo.key.length === 0) return null;
  const rawKey = combo.key;
  const isFunctionKey = (extendedFunctionKeys ? /^F([1-9]|1[0-9])$/ : /^F([1-9]|1[0-2])$/).test(rawKey);
  let mappedKey = null;
  if (isFunctionKey) {
    mappedKey = rawKey;
  } else if (rawKey.length === 1 && /[a-z0-9]/i.test(rawKey)) {
    mappedKey = rawKey.toUpperCase();
  } else if (hasOwn(COMMAND_KEY_MAP, rawKey)) {
    mappedKey = COMMAND_KEY_MAP[rawKey];
  }
  if (mappedKey === null) return null;

  const modifiers = [];
  if (isMac) {
    if (combo.meta) modifiers.push("Ctrl");
    if (combo.ctrl) modifiers.push("MacCtrl");
  } else if (combo.ctrl) {
    modifiers.push("Ctrl");
  }
  if (combo.alt) modifiers.push("Alt");
  const primaryCount = modifiers.length;
  if (combo.shift) modifiers.push("Shift");
  if (!isFunctionKey && primaryCount === 0) return null;
  return [...modifiers, mappedKey].join("+");
}

// Canonical commands-format string for comparisons: Firefox treats macOS
// "Command" as "Ctrl" and ignores modifier order.
const COMMAND_MODIFIER_ORDER = ["Ctrl", "MacCtrl", "Alt", "Shift"];
function canonicalCommandShortcut(format, isMac) {
  if (typeof format !== "string" || !format) return "";
  const tokens = format.split("+");
  const key = tokens.pop();
  const modifiers = tokens.map((token) => (isMac && token === "Command" ? "Ctrl" : token));
  modifiers.sort((a, b) => COMMAND_MODIFIER_ORDER.indexOf(a) - COMMAND_MODIFIER_ORDER.indexOf(b));
  return [...modifiers, key].join("+");
}

// Commands-format tokens (post shortcutToCommandFormat) that commonly collide
// with a shortcut Firefox itself already owns. "Ctrl" here means whichever
// physical key shortcutToCommandFormat already normalized to the primary
// modifier (Cmd on macOS, physical Ctrl elsewhere) — the same normalization
// Firefox's own chrome shortcuts use, so one list covers every platform.
// This is a heuristic, not a guarantee: browser.commands.update() accepting a
// shortcut never proves Firefox will deliver it (MDN commands.json; Mozilla
// bug 1272198). Extension-vs-extension conflicts are unobservable here too.
const RESERVED_BROWSER_SHORTCUTS = new Set([
  "Ctrl+S", "Ctrl+T", "Ctrl+W", "Ctrl+N", "Ctrl+L", "Ctrl+F", "Ctrl+R", "Ctrl+D", "Ctrl+H", "Ctrl+J", "Ctrl+P",
  "Ctrl+Shift+T", "Ctrl+Shift+N", "Ctrl+Shift+P", "Ctrl+Shift+Delete",
  "Ctrl+1", "Ctrl+2", "Ctrl+3", "Ctrl+4", "Ctrl+5", "Ctrl+6", "Ctrl+7", "Ctrl+8", "Ctrl+9",
]);

// Non-blocking: a heuristic hint, not proof either way. Empty string means no
// known collision.
function reservedShortcutWarning(commandShortcut) {
  if (typeof commandShortcut !== "string" || commandShortcut.length === 0) return "";
  return RESERVED_BROWSER_SHORTCUTS.has(commandShortcut)
    ? "This combination is commonly reserved by the browser and may not always trigger."
    : "";
}

function commandDisplayLabel(commandName) {
  if (commandName === "search-tabs") return "Search tabs";
  if (commandName === "show-all-groups") return "Show all groups";
  if (commandName === "cycle-lens-next") return "Cycle to next lens";
  if (commandName === "cycle-lens-prev") return "Cycle to previous lens";
  const lensSlot = /^activate-lens-([1-9])$/.exec(commandName);
  if (lensSlot) {
    const lens = state.lenses[Number(lensSlot[1]) - 1];
    return lens ? `Activate "${lens.name}"` : `Activate lens ${lensSlot[1]}`;
  }
  return commandName;
}

// Every currently-bound command as {commandName, commandShortcut}, used to
// block a new binding that would silently steal an existing one out from
// under it. state.commandShortcuts (from commands.getAll()) is the source of
// truth once it has been populated; the in-page-only fallback covers the
// narrow window before that first sync when browser.commands is unavailable.
function allCommandShortcutEntries() {
  const entries = [];
  const seen = new Set();
  for (const [commandName, commandShortcut] of Object.entries(state.commandShortcuts || {})) {
    if (typeof commandShortcut === "string" && commandShortcut.length > 0) {
      entries.push({ commandName, commandShortcut });
      seen.add(commandName);
    }
  }
  if (!seen.has("search-tabs") && state.tabSearchShortcut) {
    const format = shortcutToCommandFormat(state.tabSearchShortcut, IS_MAC);
    if (format) entries.push({ commandName: "search-tabs", commandShortcut: format });
  }
  return entries;
}

function findDuplicateCommand(commandShortcut, excludeCommandName) {
  const match = allCommandShortcutEntries().find(
    (entry) => entry.commandName !== excludeCommandName &&
      canonicalCommandShortcut(entry.commandShortcut, IS_MAC) === canonicalCommandShortcut(commandShortcut, IS_MAC),
  );
  return match ? match.commandName : null;
}

// Present a stored commands-format string ("MacCtrl+Shift+K") for display,
// mirroring formatShortcut's plain-text style. Empty string -> "Not set".
function formatCommandShortcut(shortcut, isMac) {
  if (typeof shortcut !== "string" || shortcut.length === 0) return "Not set";
  const tokens = shortcut.split("+");
  const parts = tokens.map((token) => {
    switch (token) {
      case "Ctrl":
      case "Command":
        return isMac ? "Cmd" : "Ctrl";
      case "MacCtrl":
        return "Ctrl";
      case "Alt":
        return isMac ? "Option" : "Alt";
      case "Shift":
        return "Shift";
      default:
        return token.length === 1 ? token.toUpperCase() : token;
    }
  });
  return parts.join(" + ");
}

function uniqueSortedTitlesFromValues(titles) {
  return [...new Set(titles.filter((title) => typeof title === "string" && title.length > 0))]
    .sort((a, b) => a.localeCompare(b));
}

async function queryFirefoxGroupSnapshot() {
  if (!browser.tabGroups || typeof browser.tabGroups.query !== "function") {
    // No tabGroups API at all: genuinely nothing to show, not a read failure.
    return { ok: true, titles: [], counts: {}, currentGroups: [] };
  }
  try {
    const groups = await browser.tabGroups.query({});
    const counts = {};
    const currentGroups = [];
    for (const group of groups) {
      if (typeof group.title !== "string") continue;
      counts[group.title] = (counts[group.title] || 0) + 1;
      currentGroups.push({
        title: group.title,
        color: typeof group.color === "string" ? group.color : null,
        savedIn: null,
        active: Boolean(group.active),
      });
    }
    return {
      ok: true,
      titles: uniqueSortedTitlesFromValues(Object.keys(counts)),
      counts,
      currentGroups,
    };
  } catch (error) {
    console.error("Firefox tab group query failed:", error);
    // Discriminated failure: an empty snapshot here would look like an empty
    // workspace and invite the user to save an empty lens.
    return { ok: false, titles: [], counts: {}, currentGroups: [] };
  }
}

function normalizeConnectionState(value) {
  if (value === "connected") {
    return "connected";
  }
  if (value === "reconnecting" || value === "connecting") {
    return "reconnecting";
  }
  return "disconnected";
}

function normalizeBusToken(value) {
  if (typeof value !== "string") {
    return "";
  }
  const token = value.trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(token) ? token : "";
}

function normalizeBusPairingStatus(value) {
  return [
    "paired",
    "pairing_failed",
    "pairing_required",
    "legacy (unpaired)",
  ].includes(value) ? value : "";
}

async function currentWindowId() {
  if (!browser.windows || typeof browser.windows.getCurrent !== "function") {
    return undefined;
  }
  try {
    const current = await browser.windows.getCurrent();
    return current && typeof current.id === "number" ? current.id : undefined;
  } catch (error) {
    console.error("Current window lookup failed:", error);
    return undefined;
  }
}

async function requestLensState(windowId) {
  try {
    return await browser.runtime.sendMessage({ type: "lens-state", windowId });
  } catch (error) {
    console.error("Lens state request failed:", error);
    return null;
  }
}

// A rejected sendMessage (background restarting, port closed) must take the same
// rollback path as a structured failure. Without this the optimistic UI keeps
// claiming an edit the background never applied, and the rejection is unhandled.
async function sendToBackground(message) {
  try {
    return await browser.runtime.sendMessage(message);
  } catch (error) {
    console.error("Background message failed:", message && message.type, error);
    return { ok: false, error: "message_failed" };
  }
}

function normalizeContainers(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter(isRecord)
    .map((container) => ({
      cookieStoreId: typeof container.cookieStoreId === "string" ? container.cookieStoreId : "",
      name: typeof container.name === "string" ? container.name.trim() : "",
      color: typeof container.color === "string" ? container.color : "",
      icon: typeof container.icon === "string" ? container.icon : "",
    }))
    .filter((container) => container.cookieStoreId && container.name);
}

async function requestContainers() {
  try {
    const response = await browser.runtime.sendMessage({ type: "tabsearch-containers" });
    return response && response.ok ? normalizeContainers(response.containers) : [];
  } catch (error) {
    return [];
  }
}

function mergeLensStateSummaries(lensSummaries) {
  if (!Array.isArray(lensSummaries)) {
    return;
  }
  const byId = new Map(state.lenses.map((lens) => [lens.id, lens]));
  for (const summary of lensSummaries) {
    if (!isRecord(summary) || typeof summary.id !== "string") continue;
    const existing = byId.get(summary.id);
    if (!existing) continue;
    if (typeof summary.name === "string" && summary.name.trim()) {
      existing.name = summary.name.trim();
    }
    if (typeof summary.icon === "string" && summary.icon.trim()) {
      existing.icon = summary.icon.trim();
    }
    if (typeof summary.color === "string" && summary.color.trim()) {
      existing.color = summary.color.trim();
    }
    snapshotSummaries.set(summary.id, isRecord(summary.snapshot) ? summary.snapshot : null);
    if (summary.active) {
      state.activeView = { kind: "lens", lensId: summary.id };
    }
  }
}
// Each loadAll is single-flight by generation: overlapping loads (init, import,
// storage-driven reloads) must not share one guard. A stale load that resolves
// after a newer one started drops its snapshot instead of clobbering fresher
// state, and each load tracks the keys changed during its own await window in a
// local set so a concurrent storage change is never overwritten.
let loadGeneration = 0;
const activeLoadChangeSets = new Set();

async function loadAll() {
  const myGen = ++loadGeneration;
  const changedKeys = new Set();
  activeLoadChangeSets.add(changedKeys);
  try {
    const windowId = await currentWindowId();
    const [stored, firefoxSnapshot, lensState, containers] = await Promise.all([
      browser.storage.local.get(STORAGE_KEYS),
      queryFirefoxGroupSnapshot(),
      requestLensState(windowId),
      requestContainers(),
    ]);
    // A newer load superseded this one while it awaited; drop the stale snapshot.
    if (myGen !== loadGeneration) {
      return;
    }
    state.windowId = windowId;
    await commitLoadedState({ stored, firefoxSnapshot, lensState, containers, changedKeys });
  } finally {
    activeLoadChangeSets.delete(changedKeys);
  }
}

async function commitLoadedState({ stored, firefoxSnapshot, lensState, containers, changedKeys }) {
  const applyStored = (key, value) => {
    if (!changedKeys.has(key)) {
      state[key] = value;
    }
  };
  applyStored("lenses", normalizeLenses(stored.lenses));
  applyStored("activeView", isRecord(stored.activeView) ? stored.activeView : { kind: "all" });
  if (!changedKeys.has("activeView")) state.historyActiveView = state.activeView;
  applyStored("lastActivation", isRecord(stored.lastActivation) ? stored.lastActivation : null);
  applyStored("legacyFocusMappingsBackup", isRecord(stored.legacyFocusMappingsBackup) ? stored.legacyFocusMappingsBackup : null);
  applyStored("seenFocusIds", normalizeSeen(stored.seenFocusIds));
  applyStored("lastFocusSeen", typeof stored.lastFocusSeen === "string" ? stored.lastFocusSeen : null);
  applyStored("lastAction", typeof stored.lastAction === "string" ? stored.lastAction : null);
  applyStored("groupTitles", normalizeStringArray(stored.groupTitles));
  if (firefoxSnapshot.ok === false) {
    // Keep the last known group snapshot rather than replacing it with "none".
    setStatus("Could not read your Firefox tab groups. Reload the page to try again.", "error");
  } else {
    state.firefoxGroupTitles = firefoxSnapshot.titles;
    state.firefoxGroupTitleCounts = firefoxSnapshot.counts;
    state.currentGroups = firefoxSnapshot.currentGroups;
  }
  state.containers = containers;
  state.containerNames = uniqueSortedTitlesFromValues(containers.map((container) => container.name));
  applyStored("unmappedFocusId", typeof stored.unmappedFocusId === "string" ? stored.unmappedFocusId : null);
  applyStored("missingGroup", typeof stored.missingGroup === "string" ? stored.missingGroup : null);
  applyStored("emptyGroup", typeof stored.emptyGroup === "string" ? stored.emptyGroup : null);
  applyStored("expandedGroups", normalizeStringArray(stored.expandedGroups));
  applyStored("collapsedGroups", normalizeStringArray(stored.collapsedGroups));
  applyStored("updateFailures", normalizeStringArray(stored.updateFailures));
  applyStored("connectionState", normalizeConnectionState(stored.connectionState));
  applyStored("lastError", normalizeLastError(stored.lastError));
  applyStored("tabSearchShortcut", "tabSearchShortcut" in stored ? normalizeShortcut(stored.tabSearchShortcut) : { ...DEFAULT_TAB_SEARCH_SHORTCUT });
  applyStored("aiProvider", normalizeProvider(stored.aiProvider));
  applyStored("aiGroupingPrompt", normalizeGroupingPrompt(stored.aiGroupingPrompt));
  applyStored("syncLenses", stored.syncLenses === true);
  applyStored("syncLastError", typeof stored.syncLastError === "string" ? stored.syncLastError : "");
  applyStored("lastProviderCheck", normalizeProviderCheck(stored.lastProviderCheck));
  applyStored("discardCollapsedTabs", stored.discardCollapsedTabs === true);
  applyStored("focusCatalog", isRecord(stored.focusCatalog) ? stored.focusCatalog : {});
  applyStored("lensSchedules", normalizeLensSchedules(stored.lensSchedules));
  applyStored("focusSessionHistory", normalizeFocusSessionHistory(stored.focusSessionHistory));
  applyStored("automationFallback", isRecord(stored.automationFallback) ? stored.automationFallback : { kind: "all" });
  applyStored("busToken", normalizeBusToken(stored.busToken));
  applyStored("busPairingStatus", normalizeBusPairingStatus(stored.busPairingStatus));
  if (isRecord(lensState)) {
    if (!changedKeys.has("activeView") && isRecord(lensState.activeView)) {
      state.activeView = lensState.activeView;
    }
    if (!changedKeys.has("lastActivation") && isRecord(lensState.lastActivation)) {
      state.lastActivation = lensState.lastActivation;
    }
    if (Array.isArray(lensState.currentGroups)) {
      const liveGroups = normalizeCurrentGroups(lensState.currentGroups);
      const liveCounts = {};
      for (const group of liveGroups) {
        liveCounts[group.title] = (liveCounts[group.title] || 0) + 1;
      }
      state.currentGroups = liveGroups;
      state.firefoxGroupTitles = uniqueSortedTitlesFromValues(Object.keys(liveCounts));
      state.firefoxGroupTitleCounts = liveCounts;
    }
    mergeLensStateSummaries(lensState.lenses);
    if (typeof lensState.busPairingStatus === "string") {
      state.busPairingStatus = normalizeBusPairingStatus(lensState.busPairingStatus);
    }
  }
  syncUntouchedDefaultLenses();

  render();
  renderProvider();
  renderGroupingPrompt();
  refreshCommandShortcuts();
}

function clearStatusUndoTimer() {
  window.clearTimeout(statusUndoTimer);
  statusUndoTimer = null;
}

function setStatus(message, kind = "") {
  clearStatusUndoTimer();
  const status = document.getElementById("status");
  status.replaceChildren(document.createTextNode(message));
  status.className = kind;
}


const TRASH_ICON =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
  'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>';

const CHEVRON_ICON =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
  'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M6 9l6 6 6-6"/></svg>';

function trustedHTMLNodes(markup) {
  const parsed = new DOMParser().parseFromString(markup, "text/html");
  return Array.from(parsed.body.childNodes, (node) => document.importNode(node, true));
}

function replaceChildrenWithTrustedHTML(element, markup) {
  element.replaceChildren(...trustedHTMLNodes(markup));
}

// ── Focus catalog fallback (bundled) ──
// MCC is the source of truth: it broadcasts id -> {name, icon, color}, which we
// cache in storage (state.focusCatalog) and prefer here. This bundled table is
// only a fallback for ids the daemon has not sent yet (daemon down / fresh
// start). The UI only depends on focusCatalogEntry().
const FOCUS_CATALOG = {
  "com.apple.focus.work": { name: "Work", icon: "briefcase", color: "#c678dd" },
  "com.apple.focus.personal-time": { name: "Personal", icon: "person", color: "#c678dd" },
  "com.apple.donotdisturb.mode.default": { name: "Do Not Disturb", icon: "moon", color: "#e5c07b" },
  "com.apple.sleep.sleep-mode": { name: "Sleep", icon: "bed", color: "#56b6c2" },
  "com.apple.donotdisturb.mode.graduationcapfill": { name: "Study", icon: "graduation-cap", color: "#61afef" },
  "com.apple.focus.reduce-interruptions": { name: "Reduce Interruptions", icon: "sparkles", color: "#e5c07b" },
};

const FOCUS_ICON_PATHS = {
  briefcase: '<rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/>',
  person: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
  moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
  bed: '<path d="M2 4v16"/><path d="M2 9h18a2 2 0 0 1 2 2v9"/><path d="M2 16h20"/><path d="M6 9v3"/>',
  "graduation-cap": '<path d="M22 10 12 5 2 10l10 5 10-5Z"/><path d="M6 12v5c0 1.7 2.7 3 6 3s6-1.3 6-3v-5"/>',
  sparkles: '<path d="m12 3 1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/><path d="M19 4v3M20.5 5.5h-3"/>',
  target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/>',
};

function focusCatalogEntry(id) {
  const cached = state.focusCatalog[id];
  if (cached && typeof cached.name === "string" && cached.name) {
    return {
      name: cached.name,
      icon: typeof cached.icon === "string" ? cached.icon : "target",
      color: typeof cached.color === "string" ? cached.color : null,
    };
  }
  return FOCUS_CATALOG[id] || { name: id, icon: "target", color: null };
}

function makeFocusIcon(iconName, color) {
  const wrap = document.createElement("span");
  wrap.className = "focus-icon";
  wrap.setAttribute("aria-hidden", "true");
  if (color) wrap.style.color = color;
  replaceChildrenWithTrustedHTML(
    wrap,
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" ' +
      'stroke-linecap="round" stroke-linejoin="round">' +
      (FOCUS_ICON_PATHS[iconName] || FOCUS_ICON_PATHS.target) +
      "</svg>"
  );
  return wrap;
}

function findLens(lensId) {
  return state.lenses.find((lens) => lens.id === lensId) || null;
}

function cloneLensForRestore(lens) {
  return {
    ...lens,
    groupSelectors: lens.groupSelectors.map((selector) => ({ ...selector })),
    triggers: { appleFocusIds: [...lens.triggers.appleFocusIds], calendarPatterns: [...lens.triggers.calendarPatterns] },
  };
}

function lensIsActive(lens) {
  return state.activeView && state.activeView.kind === "lens" && state.activeView.lensId === lens.id;
}

function provisionalDefaultName() {
  return `Lens ${state.lenses.length + 1}`;
}

function isProvisionalDefaultName(name) {
  return typeof name === "string" && /^Lens \d+$/.test(name.trim());
}

function lensHasNoBindings(lens) {
  return lens.groupSelectors.length === 0 && lens.triggers.appleFocusIds.length === 0 && lens.triggers.calendarPatterns.length === 0;
}

function syncUntouchedDefaultLenses() {
  const liveIds = new Set(state.lenses.map((lens) => lens.id));
  for (const lens of state.lenses) {
    if (!userNamedLensIds.has(lens.id) && isProvisionalDefaultName(lens.name) && lensHasNoBindings(lens)) {
      untouchedDefaultLensIds.add(lens.id);
    } else {
      untouchedDefaultLensIds.delete(lens.id);
    }
  }
  for (const lensId of [...untouchedDefaultLensIds]) {
    if (!liveIds.has(lensId)) {
      untouchedDefaultLensIds.delete(lensId);
      userNamedLensIds.delete(lensId);
    }
  }
  for (const lensId of [...userNamedLensIds]) {
    if (!liveIds.has(lensId)) {
      userNamedLensIds.delete(lensId);
    }
  }
}

function lensHasUntouchedDefaultName(lens) {
  return !userNamedLensIds.has(lens.id) &&
    isProvisionalDefaultName(lens.name) &&
    (untouchedDefaultLensIds.has(lens.id) || lensHasNoBindings(lens));
}

function firstBindingAutoNamePatch(lens, proposedName, isFirstBinding) {
  const name = typeof proposedName === "string" ? proposedName.trim() : "";
  if (!isFirstBinding || !name || !lensHasUntouchedDefaultName(lens)) {
    return {};
  }
  untouchedDefaultLensIds.delete(lens.id);
  return { name };
}

function nextLensColor() {
  const used = new Set(state.lenses.map((lens) => (lens.color || "").toLowerCase()).filter(Boolean));
  const unused = LENS_COLOR_PALETTE.find((color) => !used.has(color.toLowerCase()));
  return unused || LENS_COLOR_PALETTE[state.lenses.length % LENS_COLOR_PALETTE.length];
}

function sharePayloadForLens(lens) {
  return {
    tabloupeLens: 1,
    lens: {
      name: lens.name,
      icon: lens.icon,
      color: lens.color,
      groupSelectors: normalizeSelectors(lens.groupSelectors),
    },
  };
}

function showLensShareFallback(code) {
  try {
    if (typeof window.prompt === "function") {
      window.prompt("Copy this lens code:", code);
      return;
    }
  } catch (error) {
    console.error("Lens share prompt failed:", error);
  }
  const input = document.getElementById("lens-import-code");
  if (input) {
    input.value = code;
    input.focus();
    input.select();
  }
  showToast("Copy the lens code shown on this page.", "ok");
}

async function shareLens(lens) {
  const code = JSON.stringify(sharePayloadForLens(lens));
  try {
    if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
      throw new Error("Clipboard API unavailable");
    }
    await navigator.clipboard.writeText(code);
    showToast("Lens copied to clipboard.", "ok");
  } catch (error) {
    showLensShareFallback(code);
  }
}

function setLensImportVisible(visible) {
  const row = document.getElementById("lens-import-row");
  const toggle = document.getElementById("import-lens-toggle");
  if (row) row.hidden = !visible;
  if (toggle) toggle.setAttribute("aria-expanded", visible ? "true" : "false");
  if (visible) {
    const input = document.getElementById("lens-import-code");
    if (input) input.focus();
  }
}

function toggleLensImport() {
  const row = document.getElementById("lens-import-row");
  setLensImportVisible(row ? row.hidden : true);
}

function closeLensImport() {
  const input = document.getElementById("lens-import-code");
  if (input) input.value = "";
  setLensImportVisible(false);
}

async function addLensFromCode() {
  const input = document.getElementById("lens-import-code");
  const code = input ? input.value : "";
  const button = document.getElementById("lens-import-add");
  if (button) button.disabled = true;
  try {
    if (await importPortableLenses(code)) {
      if (input) input.value = "";
      setLensImportVisible(false);
    }
  } finally {
    if (button) button.disabled = false;
  }
}

async function importPortableLenses(code) {
  const result = await sendToBackground({ type: "lens-import", code });
  const imported = result && Array.isArray(result.lenses) ? result.lenses : result && result.lens ? [result.lens] : [];
  if (!result || result.ok !== true || imported.length === 0) {
    showToast(`Could not import lenses${result && result.error ? `: ${result.error}` : "."}`, "error");
    return false;
  }
  const ids = new Set(imported.map((lens) => lens.id));
  state.lenses = normalizeLenses([...state.lenses.filter((lens) => !ids.has(lens.id)), ...imported]);
  render();
  showToast(`${imported.length} lens${imported.length === 1 ? "" : "es"} added.`, "ok");
  return true;
}

function sharePayloadForPack(lenses) {
  return { tabloupeLensPack: 1, lenses: lenses.map((lens) => sharePayloadForLens(lens).lens) };
}

async function exportLensPack() {
  const code = JSON.stringify(sharePayloadForPack(state.lenses));
  try {
    await navigator.clipboard.writeText(code);
    showToast("Lens pack copied to clipboard.", "ok");
  } catch (error) {
    setLensImportVisible(true);
    showLensShareFallback(code);
  }
}

const STARTER_LENSES = {
  Developer: { name: "Developer", icon: "terminal", color: "#0060df", groupSelectors: [
    { type: "urlHost", value: "github.com" }, { type: "urlHost", value: "stackoverflow.com" }, { type: "glob", value: "*Dev*" },
  ] },
  Researcher: { name: "Researcher", icon: "book", color: "#7c5cff", groupSelectors: [
    { type: "urlHost", value: "scholar.google.com" }, { type: "urlHost", value: "arxiv.org" }, { type: "glob", value: "*Research*" },
  ] },
  Shopping: { name: "Shopping", icon: "cart", color: "#ff9400", groupSelectors: [
    { type: "urlHost", value: "www.amazon.com" }, { type: "urlHost", value: "www.ebay.com" }, { type: "glob", value: "*Shop*" },
  ] },
};

async function importStarterLens() {
  const picker = document.getElementById("lens-template");
  const button = document.getElementById("lens-template-add");
  const template = picker && STARTER_LENSES[picker.value];
  if (!template) return;
  button.disabled = true;
  try {
    await importPortableLenses(JSON.stringify({ tabloupeLensPack: 1, lenses: [template] }));
  } finally {
    button.disabled = false;
  }
}

function makeSnapshotControls(lens) {
  const row = document.createElement("div");
  row.className = "snapshot-controls";
  const summary = snapshotSummaries.get(lens.id);
  const action = snapshotActions.get(lens.id);
  const status = document.createElement("span");
  status.className = `snapshot-status${action && action.error ? " error" : ""}`;
  status.setAttribute("role", "status");
  status.textContent = action ? action.message : summary
    ? `${summary.tabCount} saved tabs · ${new Date(summary.at).toLocaleString()}`
    : "No saved snapshot.";
  for (const [type, label] of [["lens-snapshot-save", "Save snapshot"], ["lens-snapshot-restore", "Restore snapshot"]]) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "secondary";
    button.textContent = label;
    button.setAttribute("aria-label", `${label} for ${lens.name}`);
    button.disabled = typeof state.windowId !== "number" || Boolean(action && action.pending) ||
      (type === "lens-snapshot-restore" && !summary);
    button.addEventListener("click", () => runSnapshotAction(lens.id, type));
    row.append(button);
  }
  if (typeof state.windowId !== "number") status.textContent = "Cannot identify this window. Reload to use snapshots.";
  row.append(status);
  return row;
}

async function runSnapshotAction(lensId, type) {
  if (typeof state.windowId !== "number" || snapshotActions.get(lensId)?.pending) return;
  snapshotActions.set(lensId, { pending: true, message: type === "lens-snapshot-save" ? "Saving snapshot…" : "Restoring snapshot…" });
  render();
  const result = await sendToBackground({ type, lensId, windowId: state.windowId });
  if (!result || result.ok !== true) {
    const partial = result && typeof result.restored === "number" ? ` Restored ${result.restored}; skipped ${result.skipped}.` : "";
    snapshotActions.set(lensId, { error: true, message: `Snapshot failed: ${result && result.error || "message_failed"}.${partial}` });
  } else if (type === "lens-snapshot-save") {
    snapshotSummaries.set(lensId, { at: result.snapshot.at, tabCount: result.snapshot.tabs.length });
    snapshotActions.set(lensId, { message: `${result.snapshot.tabs.length} tabs saved.` });
  } else {
    snapshotActions.set(lensId, { message: `Restored ${result.restored} tabs; skipped ${result.skipped}.` });
    await refreshLensState();
  }
  render();
}

function selectorKey(selector) {
  return `${selector.type}:${selector.value}`;
}

function lensSelectorValues(lens, type) {
  return lens.groupSelectors
    .filter((selector) => selector.type === type)
    .map((selector) => selector.value);
}

function makeRowDatalist(listId, excluded) {
  const datalist = document.createElement("datalist");
  datalist.id = listId;
  const excludedSet = new Set(excluded);
  const available = state.firefoxGroupTitles.filter((title) => !excludedSet.has(title));
  datalist.replaceChildren(...available.map((title) => {
    const option = document.createElement("option");
    option.value = title;
    return option;
  }));
  return datalist;
}

function makeContainerDatalist(listId, excluded) {
  const datalist = document.createElement("datalist");
  datalist.id = listId;
  const excludedSet = new Set(excluded.map((value) => value.toLowerCase()));
  const available = state.containerNames.filter((name) => !excludedSet.has(name.toLowerCase()));
  datalist.replaceChildren(...available.map((name) => {
    const option = document.createElement("option");
    option.value = name;
    return option;
  }));
  return datalist;
}

function replaceLensInState(lensId, patch) {
  const index = state.lenses.findIndex((lens) => lens.id === lensId);
  if (index === -1) {
    return null;
  }
  const current = state.lenses[index];
  const next = normalizeLens({
    ...current,
    ...patch,
    triggers: patch.triggers || current.triggers,
    groupSelectors: patch.groupSelectors || current.groupSelectors,
    updatedAt: Date.now(),
  });
  if (!next) {
    return null;
  }
  state.lenses.splice(index, 1, next);
  return next;
}

// Serialize edits and build list patches from committed storage, never a pending UI snapshot.
let lensWriteQueue = Promise.resolve();
function persistLensPatch(lensId, patchOrUpdate, statusMessage = "Saved") {
  lensWriteQueue = lensWriteQueue.catch(() => {}).then(async () => {
    const stored = await browser.storage.local.get("lenses");
    const lens = normalizeLenses(stored.lenses).find((entry) => entry.id === lensId);
    if (!lens) {
      setStatus("Lens not found.", "error");
      return null;
    }
    const patch = typeof patchOrUpdate === "function" ? patchOrUpdate(lens) : patchOrUpdate;
    if (!patch) return lens;
    const result = await sendToBackground({ type: "lens-update", lensId, patch });
    if (!result || result.ok !== true) {
      await reloadLensesFromStorage();
      setStatus("Save failed. Please try again.", "error");
      return null;
    }
    const next = replaceLensInState(lensId, patch);
    render();
    setStatus(statusMessage, "ok");
    return next;
  });
  return lensWriteQueue;
}

async function reloadLensesFromStorage() {
  const stored = await browser.storage.local.get("lenses");
  state.lenses = normalizeLenses(stored.lenses);
  render();
}

function selectorFromText(value) {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed) {
    return null;
  }
  return { type: isGlobPattern(trimmed) ? "glob" : "title", value: trimmed };
}

function selectorFromTypedInput(type, value) {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed) {
    return null;
  }
  if (type === "title") return selectorFromText(trimmed);
  return normalizeSelector({ type, value: trimmed });
}

function addSelectorToLens(lensId, selector) {
  const normalized = normalizeSelector(selector);
  if (!normalized) return;
  activeAdderId = lensId;
  if (normalized.type === "glob") {
    expandedLensRows.add(lensId);
  }
  persistLensPatch(lensId, (lens) => {
    if (lens.groupSelectors.some((existing) => selectorKey(existing) === selectorKey(normalized))) return null;
    return {
      groupSelectors: [...lens.groupSelectors, normalized],
      ...firstBindingAutoNamePatch(lens, normalized.type === "title" ? normalized.value : "", lens.groupSelectors.length === 0),
    };
  }, "Group saved").catch((error) => {
    console.error("Lens group save failed:", error);
    setStatus("Save failed. See extension console.", "error");
  });
}

function removeSelectorFromLens(lensId, selector) {
  const normalized = normalizeSelector(selector);
  if (!normalized) return;
  const removeKey = selectorKey(normalized);
  persistLensPatch(lensId, (lens) => ({
    groupSelectors: lens.groupSelectors.filter((existing) => selectorKey(existing) !== removeKey),
  }), "Group removed").catch((error) => {
    console.error("Lens group removal failed:", error);
    setStatus("Save failed. See extension console.", "error");
  });
}
function addCalendarPatternToLens(lensId, value) {
  const pattern = typeof value === "string" ? value.trim() : "";
  if (!pattern) return;
  persistLensPatch(lensId, (lens) => {
    if (lens.triggers.calendarPatterns.includes(pattern)) return null;
    return {
      triggers: { ...lens.triggers, calendarPatterns: [...lens.triggers.calendarPatterns, pattern] },
      ...firstBindingAutoNamePatch(lens, pattern, lensHasNoBindings(lens)),
    };
  }, "Calendar pattern saved").catch((error) => {
    console.error("Calendar pattern save failed:", error);
    setStatus("Save failed. See extension console.", "error");
  });
}

function removeCalendarPatternFromLens(lensId, pattern) {
  persistLensPatch(lensId, (lens) => ({
    triggers: {
      ...lens.triggers,
      calendarPatterns: lens.triggers.calendarPatterns.filter((entry) => entry !== pattern),
    },
  }), "Calendar pattern removed").catch((error) => {
    console.error("Calendar pattern removal failed:", error);
    setStatus("Save failed. See extension console.", "error");
  });
}


function globToRegExp(pattern) {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const body = escaped.replace(/\\\*/g, ".*").replace(/\\\?/g, ".");
  return new RegExp(`^${body}$`);
}

function selectorMatchesTitle(selector, title) {
  if (selector.type === "title") {
    return selector.value === title;
  }
  if (selector.type === "glob") {
    return globToRegExp(selector.value).test(title);
  }
  if (selector.type === "regex") {
    return !selectorValidationError("regex", selector.value) && new RegExp(selector.value).test(title.slice(0, 512));
  }
  return false;
}

function selectorMatchCount(selector) {
  if (selector.type === "title") {
    return state.firefoxGroupTitleCounts[selector.value] || 0;
  }
  if (selector.type === "container") {
    const target = selector.value.toLowerCase();
    return state.containerNames.some((name) => name.toLowerCase() === target) ? 1 : 0;
  }
  if (selector.type === "color") return state.currentGroups.filter((group) => group.color === selector.value).length;
  if (selector.type === "urlHost") {
    if (state.currentGroups.some((group) => !Array.isArray(group.urlHosts))) return null;
    return state.currentGroups.filter((group) => group.urlHosts.some((host) => host.toLowerCase() === selector.value)).length;
  }
  return Object.entries(state.firefoxGroupTitleCounts).reduce((count, [title, titleCount]) => {
    return selectorMatchesTitle(selector, title) ? count + titleCount : count;
  }, 0);
}

function makeChip(lensId, selector) {
  const chip = document.createElement("span");
  const count = selectorMatchCount(selector);
  chip.className = `group-chip${selector.type === "glob" ? " group-chip-pattern" : ""}${selector.type === "container" ? " group-chip-container" : ""}${count === 0 ? " is-muted" : ""}`;
  const label = document.createElement("span");
  label.className = "group-chip-label";
  label.textContent = selector.value || "Untitled group";
  chip.append(label);

  if (selector.type !== "title") {
    const badge = document.createElement("span");
    badge.className = "group-chip-badge";
    badge.textContent = selector.type === "glob" ? "pattern" : selector.type === "urlHost" ? "host" : selector.type;
    chip.append(badge);
  }
  if (count === 0 || count === null) {
    const meta = document.createElement("span");
    meta.className = "group-chip-meta";
    meta.textContent = count === null ? "checked on activation" : "no match";
    chip.append(meta);
  } else if (selector.type !== "title") {
    const meta = document.createElement("span");
    meta.className = "group-chip-meta";
    meta.textContent = `matches ${count}`;
    chip.append(meta);
  } else if (count > 1) {
    const meta = document.createElement("span");
    meta.className = "group-chip-meta";
    meta.textContent = `in ${count} groups`;
    chip.append(meta);
  }

  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "group-chip-remove";
  remove.setAttribute("aria-label", `Remove ${selector.value || "Untitled group"}`);
  remove.textContent = "\u00d7";
  remove.addEventListener("click", () => removeSelectorFromLens(lensId, selector));
  chip.append(remove);
  return chip;
}

function makePatternChip(lensId, selector) {
  const chip = makeChip(lensId, selector);
  chip.querySelector(".group-chip-remove").setAttribute("aria-label", `Remove pattern ${selector.value}`);
  return chip;
}
function makeCalendarPatternChip(lensId, pattern) {
  const chip = document.createElement("span");
  chip.className = "group-chip group-chip-pattern";
  const label = document.createElement("span");
  label.className = "group-chip-label";
  label.textContent = pattern;
  const badge = document.createElement("span");
  badge.className = "group-chip-badge";
  badge.textContent = "calendar";
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "group-chip-remove";
  remove.setAttribute("aria-label", `Remove calendar pattern ${pattern}`);
  remove.textContent = "\u00d7";
  remove.addEventListener("click", () => removeCalendarPatternFromLens(lensId, pattern));
  chip.append(label, badge, remove);
  return chip;
}


function lensIconGlyph(icon) {
  const glyphs = {
    briefcase: "\ud83d\udcbc",
    book: "\ud83d\udcd6",
    circle: "\u25e6",
    moon: "\ud83c\udf19",
    person: "\ud83d\udc64",
    reading: "\ud83d\udcd6",
    sparkles: "\u2726",
    target: "\u25ce",
  };
  if (!icon) return "L";
  return glyphs[icon] || icon.slice(0, 2);
}

function makeLensStyleEditor(lens) {
  const editor = document.createElement("div");
  editor.className = "lens-style-editor";

  const iconLabel = document.createElement("label");
  const iconText = document.createElement("span");
  iconText.textContent = "Icon";
  const iconInput = document.createElement("input");
  iconInput.type = "text";
  iconInput.value = lens.icon || "";
  iconInput.placeholder = "briefcase";
  iconInput.setAttribute("aria-label", `Icon for ${lens.name}`);
  iconInput.addEventListener("change", () => {
    const icon = iconInput.value.trim() || "circle";
    persistLensPatch(lens.id, { icon }, "Icon saved").catch((error) => {
      console.error("Lens icon save failed:", error);
      setStatus("Save failed. See extension console.", "error");
    });
  });
  iconLabel.append(iconText, iconInput);

  const colorLabel = document.createElement("label");
  const colorText = document.createElement("span");
  colorText.textContent = "Color";
  const colorInput = document.createElement("input");
  colorInput.type = "color";
  colorInput.value = /^#[0-9a-f]{6}$/i.test(lens.color || "") ? lens.color : "#7c5cff";
  colorInput.setAttribute("aria-label", `Color for ${lens.name}`);
  colorInput.addEventListener("change", () => {
    persistLensPatch(lens.id, { color: colorInput.value || null }, "Color saved").catch((error) => {
      console.error("Lens color save failed:", error);
      setStatus("Save failed. See extension console.", "error");
    });
  });
  colorLabel.append(colorText, colorInput);

  editor.append(iconLabel, colorLabel);
  return editor;
}

function makeLensIcon(lens) {
  const wrap = document.createElement("span");
  wrap.className = "lens-icon-wrap";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "lens-icon-button";
  button.textContent = lensIconGlyph(lens.icon || lens.name);
  button.title = "Edit lens icon and color";
  button.setAttribute("aria-label", `Edit icon and color for ${lens.name}`);
  if (lens.color) {
    button.style.color = lens.color;
  }
  button.addEventListener("click", () => {
    openIconEditorId = openIconEditorId === lens.id ? null : lens.id;
    render();
  });
  wrap.append(button);
  if (openIconEditorId === lens.id) {
    const popover = document.createElement("div");
    popover.className = "lens-icon-popover";
    popover.append(makeLensStyleEditor(lens));
    wrap.append(popover);
  }
  return wrap;
}

function dragPayloadFromEvent(event) {
  if (dragState) {
    return dragState;
  }
  const raw = event.dataTransfer && event.dataTransfer.getData("application/x-tab-lens");
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    return null;
  }
}

function makeDraggable(element, payload) {
  element.draggable = true;
  element.addEventListener("dragstart", (event) => {
    dragState = payload;
    element.classList.add("is-dragging");
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = payload.type === "focus" ? "move" : "copy";
      event.dataTransfer.setData("application/x-tab-lens", JSON.stringify(payload));
      event.dataTransfer.setData("text/plain", payload.value);
    }
  });
  element.addEventListener("dragend", () => {
    dragState = null;
    element.classList.remove("is-dragging");
  });
  return element;
}

function makeDropTarget(element, acceptedType, onDrop) {
  const accepts = (event) => {
    const payload = dragPayloadFromEvent(event);
    return payload && payload.type === acceptedType;
  };
  element.addEventListener("dragenter", (event) => {
    if (!accepts(event)) return;
    event.preventDefault();
    element.classList.add("is-drop-active");
  });
  element.addEventListener("dragover", (event) => {
    if (!accepts(event)) return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = acceptedType === "focus" ? "move" : "copy";
    }
    element.classList.add("is-drop-active");
  });
  element.addEventListener("dragleave", () => {
    element.classList.remove("is-drop-active");
  });
  element.addEventListener("drop", (event) => {
    const payload = dragPayloadFromEvent(event);
    element.classList.remove("is-drop-active");
    if (!payload || payload.type !== acceptedType) return;
    event.preventDefault();
    onDrop(payload.value);
  });
  return element;
}

function focusUiGated() {
  return IS_MAC ||
    Object.keys(state.seenFocusIds).length > 0 ||
    Object.keys(state.focusCatalog).length > 0 ||
    state.lenses.some((lens) => lens.triggers.appleFocusIds.length > 0);
}

function sortedFocusIds() {
  const ids = new Set([
    ...Object.keys(state.focusCatalog),
    ...Object.keys(state.seenFocusIds),
  ]);
  for (const lens of state.lenses) {
    for (const id of lens.triggers.appleFocusIds) {
      ids.add(id);
    }
  }
  const order = new Map(DEFAULT_FOCUS_ORDER.map((id, index) => [id, index]));
  return [...ids].sort((a, b) => {
    const aIndex = order.has(a) ? order.get(a) : Number.MAX_SAFE_INTEGER;
    const bIndex = order.has(b) ? order.get(b) : Number.MAX_SAFE_INTEGER;
    if (aIndex !== bIndex) {
      return aIndex - bIndex;
    }
    return focusCatalogEntry(a).name.localeCompare(focusCatalogEntry(b).name);
  });
}

function lensBoundToAppleFocusId(focusId) {
  return state.lenses.find((lens) => lens.triggers.appleFocusIds.includes(focusId)) || null;
}

function unlinkedFocusIds() {
  return sortedFocusIds().filter((id) => !lensBoundToAppleFocusId(id));
}

async function linkFocusToLens(lensId, focusId) {
  if (!focusId) return;
  const targetLens = lensId ? findLens(lensId) : null;
  const entry = focusCatalogEntry(focusId);
  const namePatch = targetLens
    ? firstBindingAutoNamePatch(targetLens, entry.name, targetLens.triggers.appleFocusIds.length === 0)
    : {};
  for (const lens of state.lenses) {
    const ids = lens.triggers.appleFocusIds.filter((id) => id !== focusId);
    if (lens.id === lensId) {
      ids.push(focusId);
      if (namePatch.name) {
        lens.name = namePatch.name;
      }
    }
    lens.triggers = { ...lens.triggers, appleFocusIds: [...new Set(ids)].sort() };
  }
  activeFocusPickerId = null;
  render();
  const message = { type: "lens-link-focus", focusId };
  if (lensId) {
    message.lensId = lensId;
  }
  const linkResult = await sendToBackground(message);
  if (!linkResult || linkResult.ok !== true) {
    await reloadLensesFromStorage();
    setStatus("Save failed. Please try again.", "error");
    return;
  }
  if (lensId && namePatch.name) {
    const nameResult = await sendToBackground({ type: "lens-update", lensId, patch: namePatch });
    if (!nameResult || nameResult.ok !== true) {
      await reloadLensesFromStorage();
      setStatus("Save failed. Please try again.", "error");
      return;
    }
  }
  setStatus(lensId ? "Focus link saved." : "Focus link removed.", "ok");
}

function makeFocusPill(lens, focusId) {
  const entry = focusCatalogEntry(focusId);
  const pill = document.createElement("span");
  pill.className = "focus-pill";
  pill.title = `When macOS Focus “${entry.name}” turns on → show this lens`;
  pill.append(document.createTextNode(`\u26a1 ${entry.name}`));
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "focus-pill-remove";
  remove.textContent = "\u00d7";
  remove.setAttribute("aria-label", `Unlink ${entry.name}`);
  remove.addEventListener("click", () => {
    linkFocusToLens(null, focusId).catch((error) => {
      console.error("Focus unlink failed:", error);
      setStatus("Save failed. See extension console.", "error");
    });
  });
  pill.append(remove);
  return pill;
}

function renderTriggerAffordance(lens) {
  if (!focusUiGated()) {
    return null;
  }
  const trigger = document.createElement("div");
  trigger.className = "lens-trigger";
  makeDropTarget(trigger, "focus", (focusId) => {
    linkFocusToLens(lens.id, focusId).catch((error) => {
      console.error("Focus link failed:", error);
      setStatus("Save failed. See extension console.", "error");
    });
  });

  for (const focusId of lens.triggers.appleFocusIds) {
    trigger.append(makeFocusPill(lens, focusId));
  }

  const pickerWrap = document.createElement("span");
  pickerWrap.className = "focus-picker-wrap";
  const pickerButton = document.createElement("button");
  const hasFocusPills = lens.triggers.appleFocusIds.length > 0;
  const pickerId = `focus-picker-${lens.id}`;
  pickerButton.type = "button";
  pickerButton.className = `secondary focus-picker-toggle${hasFocusPills ? " compact" : ""}`;
  pickerButton.textContent = hasFocusPills ? "+" : "Activate when\u2026";
  pickerButton.title = "Link a macOS Focus mode";
  pickerButton.setAttribute("aria-label", `Link a macOS Focus mode to ${lens.name}`);
  pickerButton.setAttribute("aria-expanded", String(activeFocusPickerId === lens.id));
  pickerButton.setAttribute("aria-controls", pickerId);
  pickerButton.addEventListener("click", () => {
    activeFocusPickerId = activeFocusPickerId === lens.id ? null : lens.id;
    render();
  });
  const picker = document.createElement("select");
  picker.id = pickerId;
  picker.className = "focus-picker";
  picker.hidden = activeFocusPickerId !== lens.id;
  picker.setAttribute("aria-label", `Activate ${lens.name} when Focus starts`);
  const placeholder = document.createElement("option");
  placeholder.value = "";
  const available = unlinkedFocusIds();
  placeholder.textContent = available.length > 0 ? "Choose Focus mode" : "No unlinked modes";
  picker.append(placeholder);
  for (const focusId of available) {
    const option = document.createElement("option");
    option.value = focusId;
    option.textContent = focusCatalogEntry(focusId).name;
    picker.append(option);
  }
  picker.disabled = available.length === 0;
  picker.addEventListener("change", () => {
    linkFocusToLens(lens.id, picker.value).catch((error) => {
      console.error("Focus link failed:", error);
      setStatus("Save failed. See extension console.", "error");
    });
  });
  pickerWrap.append(pickerButton, picker);
  trigger.append(pickerWrap);
  if (activeFocusPickerId === lens.id) {
    window.setTimeout(() => {
      const nextPicker = document.getElementById(pickerId);
      if (nextPicker && !nextPicker.hidden && !nextPicker.disabled) nextPicker.focus();
    }, 0);
  }
  return trigger;
}

function helperStatusText() {
  if (state.connectionState === "connected") {
    return "Helper connected";
  }
  if (state.connectionState === "reconnecting") {
    return "Reconnecting";
  }
  return "No helper connected";
}

function busPairingStatusText() {
  if (state.busPairingStatus === "paired") {
    return "Pairing: paired";
  }
  if (state.busPairingStatus === "pairing_failed") {
    return "Pairing: failed";
  }
  if (state.busPairingStatus === "pairing_required") {
    return "Pairing: required";
  }
  if (state.busPairingStatus === "legacy (unpaired)") {
    return "Pairing: legacy (unpaired)";
  }
  return state.busToken ? "Pairing token saved" : "Pairing token not saved";
}

function busPairingStatusClass() {
  return `pairing-${(state.busPairingStatus || "unknown").replace(/[^a-z0-9_-]+/g, "-")}`;
}

function renderAutomationSettings() {
  const helper = document.getElementById("automation-helper-status");
  if (helper) {
    helper.className = `helper-status ${state.connectionState}`.trim();
    helper.textContent = helperStatusText();
  }
  const pairing = document.getElementById("automation-pairing-status");
  if (pairing) {
    pairing.className = `helper-status ${busPairingStatusClass()}`;
    pairing.textContent = busPairingStatusText();
  }
  const token = document.getElementById("bus-token");
  if (token && document.activeElement !== token) {
    token.value = state.busToken;
  }
}

async function saveBusToken() {
  const input = document.getElementById("bus-token");
  const token = input ? input.value.trim().toLowerCase() : "";
  if (token && !/^[0-9a-f]{64}$/.test(token)) {
    showToast("Pairing token must be 64 lowercase hex characters.", "error");
    return;
  }
  const previous = state.busToken;
  // Persist first: committing the field and in-memory state before the write
  // would show a token the background never received.
  try {
    if (token) {
      await browser.storage.local.set({ busToken: token });
    } else if (browser.storage.local.remove) {
      await browser.storage.local.remove("busToken");
    } else {
      await browser.storage.local.set({ busToken: null });
    }
  } catch (error) {
    console.error("Pairing token save failed:", error);
    state.busToken = previous;
    if (input) {
      input.value = previous || "";
    }
    showToast("Could not save the pairing token. Nothing changed.", "error");
    return;
  }
  state.busToken = token;
  if (input) {
    input.value = token;
  }
  showToast(token ? "Pairing token saved." : "Pairing token cleared.", "ok");
}

function commitLensName(lens, input) {
  const name = input.value.trim();
  if (!name || name === lens.name) {
    input.value = lens.name;
    return;
  }
  untouchedDefaultLensIds.delete(lens.id);
  userNamedLensIds.add(lens.id);
  persistLensPatch(lens.id, { name }, "Lens renamed").catch((error) => {
    console.error("Lens rename failed:", error);
    setStatus("Save failed. See extension console.", "error");
  });
}

async function persistLensOrder(orderedIds) {
  await browser.runtime.sendMessage({ type: "lens-reorder", orderedIds });
  setStatus("Lens order saved.", "ok");
}

function moveLensToIndex(lensId, nextIndex) {
  const currentIndex = state.lenses.findIndex((lens) => lens.id === lensId);
  if (currentIndex === -1) return;
  const boundedIndex = Math.max(0, Math.min(nextIndex, state.lenses.length - 1));
  if (boundedIndex === currentIndex) return;
  const [lens] = state.lenses.splice(currentIndex, 1);
  state.lenses.splice(boundedIndex, 0, lens);
  const orderedIds = state.lenses.map((entry) => entry.id);
  render();
  persistLensOrder(orderedIds).catch((error) => {
    console.error("Lens reorder failed:", error);
    setStatus("Save failed. See extension console.", "error");
  });
}

function makeRowDragHandle(card, lens) {
  const handle = document.createElement("button");
  handle.type = "button";
  handle.className = "drag-handle";
  handle.textContent = "\u283f";
  handle.title = "Drag to reorder";
  handle.setAttribute("aria-label", `Reorder ${lens.name}`);
  handle.draggable = true;
  handle.addEventListener("dragstart", (event) => {
    rowDragState = { lensId: lens.id };
    card.classList.add("is-dragging");
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", lens.id);
    }
  });
  handle.addEventListener("dragend", () => {
    rowDragState = null;
    card.classList.remove("is-dragging");
  });
  return handle;
}

function makeRowDropTarget(card, lens) {
  card.addEventListener("dragenter", (event) => {
    if (!rowDragState || rowDragState.lensId === lens.id) return;
    event.preventDefault();
    card.classList.add("is-row-drop-target");
  });
  card.addEventListener("dragover", (event) => {
    if (!rowDragState || rowDragState.lensId === lens.id) return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = "move";
    }
  });
  card.addEventListener("dragleave", () => {
    card.classList.remove("is-row-drop-target");
  });
  card.addEventListener("drop", (event) => {
    card.classList.remove("is-row-drop-target");
    if (!rowDragState || rowDragState.lensId === lens.id) return;
    event.preventDefault();
    moveLensToIndex(rowDragState.lensId, state.lenses.findIndex((entry) => entry.id === lens.id));
    rowDragState = null;
  });
}

function scheduleForLens(lensId) {
  return state.lensSchedules.find((schedule) => schedule.lensId === lensId) || {
    lensId,
    enabled: false,
    days: [1, 2, 3, 4, 5],
    start: "09:00",
    end: "17:00",
  };
}

// Schedule writes are serialized and each recomputes from the authoritative
// stored array, not mutable UI state. Two rapid edits (two lenses, or two
// fields) otherwise read-modify-write a stale whole-array snapshot and silently
// revert one another.
let scheduleWriteQueue = Promise.resolve();
function persistLensSchedule(lensId, patch) {
  scheduleWriteQueue = scheduleWriteQueue.catch(() => {}).then(async () => {
    const stored = await browser.storage.local.get("lensSchedules");
    const schedules = normalizeLensSchedules(stored.lensSchedules);
    const index = schedules.findIndex((schedule) => schedule.lensId === lensId);
    const existing = index === -1 ? scheduleForLens(lensId) : schedules[index];
    const next = { ...existing, ...patch, lensId };
    if (index === -1) {
      schedules.push(next);
    } else {
      schedules[index] = next;
    }
    const normalized = normalizeLensSchedules(schedules);
    // Persist before committing to state: a rejected write must leave the page
    // showing the schedule automation still uses.
    await browser.storage.local.set({ lensSchedules: normalized });
    state.lensSchedules = normalized;
    render();
  });
  return scheduleWriteQueue;
}

function makeScheduleEditor(lens) {
  const schedule = scheduleForLens(lens.id);
  const wrap = document.createElement("div");
  wrap.className = "schedule-editor";
  const label = document.createElement("label");
  label.className = "toggle";
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.checked = schedule.enabled;
  checkbox.addEventListener("change", () => {
    persistLensSchedule(lens.id, { enabled: checkbox.checked }).catch((error) => {
      console.error("Schedule save failed:", error);
      setStatus("Schedule save failed. See extension console.", "error");
    });
  });
  label.append(checkbox, document.createElement("span"));
  label.lastChild.textContent = "Activate on a schedule";

  const row = document.createElement("div");
  row.className = "schedule-row";
  const start = document.createElement("input");
  start.type = "time";
  start.value = schedule.start;
  const end = document.createElement("input");
  end.type = "time";
  end.value = schedule.end;
  const days = document.createElement("input");
  days.type = "text";
  days.className = "mono";
  days.value = schedule.days.join(",");
  days.placeholder = "1,2,3,4,5";
  days.setAttribute("aria-label", `Schedule days for ${lens.name}`);
  const save = document.createElement("button");
  save.type = "button";
  save.className = "secondary compact";
  save.textContent = "Save schedule";
  save.addEventListener("click", () => {
    const parsedDays = days.value.split(",")
      .map((part) => Number.parseInt(part.trim(), 10))
      .filter((day) => Number.isInteger(day) && day >= 0 && day <= 6);
    persistLensSchedule(lens.id, { start: start.value || "09:00", end: end.value || "17:00", days: parsedDays }).catch((error) => {
      console.error("Schedule save failed:", error);
      setStatus("Schedule save failed. See extension console.", "error");
    });
  });
  row.append("Days ", days, " from ", start, " to ", end, save);
  const hint = document.createElement("p");
  hint.className = "field-hint";
  hint.textContent = "Days use 0=Sun through 6=Sat. Schedules are ignored while a live Apple Focus activation owns the current view.";
  wrap.append(label, row, hint);
  return wrap;
}
function makeCalendarPatternEditor(lens) {
  const wrap = document.createElement("div");
  wrap.className = "calendar-editor";
  const heading = document.createElement("p");
  heading.className = "selector-heading";
  heading.textContent = "Calendar events";
  const chips = document.createElement("span");
  chips.className = "group-chips";
  for (const pattern of lens.triggers.calendarPatterns) {
    chips.append(makeCalendarPatternChip(lens.id, pattern));
  }
  const input = document.createElement("input");
  input.type = "text";
  input.className = "group-chip-input";
  input.autocomplete = "off";
  input.placeholder = "+ add event pattern\u2026";
  input.setAttribute("aria-label", `Add a calendar event pattern to ${lens.name}`);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      addCalendarPatternToLens(lens.id, input.value);
    } else if (event.key === "Escape") {
      input.value = "";
      input.blur();
    }
  });
  chips.append(input);
  const hint = document.createElement("p");
  hint.className = "field-hint";
  hint.textContent = "Activates this lens while a matching calendar event is running. Configure calendar subscriptions below, or enable calendar events in the optional macOS helper. Glob patterns match event titles.";
  wrap.append(heading, chips, hint);
  return wrap;
}



function renderLensCard(lens, index) {
  const card = document.createElement("article");
  const isActive = lensIsActive(lens);
  card.className = "lens-card lens-row";
  card.dataset.lensId = lens.id;
  if (lens.color) {
    card.style.setProperty("--lens-color", lens.color);
  }
  if (isActive) {
    card.classList.add("is-active");
  }
  makeRowDropTarget(card, lens);

  const header = document.createElement("div");
  header.className = "lens-card-header";
  header.append(makeRowDragHandle(card, lens));
  header.append(makeLensIcon(lens));

  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.className = "lens-name-input";
  nameInput.value = lens.name;
  nameInput.setAttribute("aria-label", `Lens name for ${lens.name}`);
  nameInput.addEventListener("blur", () => commitLensName(lens, nameInput));
  nameInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      nameInput.blur();
    } else if (event.key === "Escape") {
      nameInput.value = lens.name;
      nameInput.blur();
    }
  });
  nameInput.addEventListener("input", () => {
    if (pendingNameEditId === lens.id) pendingNameEditId = null;
  });
  nameInput.addEventListener("blur", () => {
    if (pendingNameEditId === lens.id) pendingNameEditId = null;
  });
  header.append(nameInput);

  const active = document.createElement("span");
  if (isActive) {
    active.className = "lens-active-pill";
    active.textContent = "\u25cf active";
  }
  header.append(active);

  const trigger = renderTriggerAffordance(lens);
  if (trigger) {
    header.append(trigger);
  } else {
    header.append(document.createElement("span"));
  }

  const actions = document.createElement("div");
  actions.className = "lens-card-actions";
  const showButton = document.createElement("button");
  showButton.type = "button";
  showButton.className = "secondary lens-show-button";
  showButton.textContent = isActive ? "Showing" : "Show";
  showButton.disabled = isActive;
  showButton.setAttribute("aria-label", `Show lens ${lens.name}`);
  showButton.addEventListener("click", () => {
    activateLensView({ kind: "lens", lensId: lens.id }).catch((error) => {
      console.error("Lens activation failed:", error);
      setStatus("Switch failed. See extension console.", "error");
    });
  });
  const shareButton = document.createElement("button");
  shareButton.type = "button";
  shareButton.className = "secondary lens-share-button";
  shareButton.textContent = "Share";
  shareButton.setAttribute("aria-label", `Share lens ${lens.name}`);
  shareButton.addEventListener("click", () => {
    shareLens(lens).catch((error) => {
      console.error("Lens share failed:", error);
      showLensShareFallback(JSON.stringify(sharePayloadForLens(lens)));
    });
  });
  const orderActions = document.createElement("span");
  orderActions.className = "row-order-actions";
  const moveUp = document.createElement("button");
  moveUp.type = "button";
  moveUp.textContent = "\u2191";
  moveUp.disabled = index === 0;
  moveUp.setAttribute("aria-label", `Move ${lens.name} up`);
  moveUp.addEventListener("click", () => moveLensToIndex(lens.id, index - 1));
  const moveDown = document.createElement("button");
  moveDown.type = "button";
  moveDown.textContent = "\u2193";
  moveDown.disabled = index === state.lenses.length - 1;
  moveDown.setAttribute("aria-label", `Move ${lens.name} down`);
  moveDown.addEventListener("click", () => moveLensToIndex(lens.id, index + 1));
  orderActions.append(moveUp, moveDown);

  const optionsBtn = document.createElement("button");
  optionsBtn.type = "button";
  optionsBtn.className = "icon-btn icon-btn-options";
  const optionsOpen = expandedLensRows.has(lens.id);
  optionsBtn.classList.toggle("is-open", optionsOpen);
  optionsBtn.setAttribute("aria-expanded", String(optionsOpen));
  optionsBtn.title = "Advanced";
  optionsBtn.setAttribute("aria-label", `Advanced options for ${lens.name}`);
  replaceChildrenWithTrustedHTML(optionsBtn, CHEVRON_ICON);

  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "icon-btn";
  remove.title = "Delete this lens";
  remove.setAttribute("aria-label", `Delete lens ${lens.name}`);
  replaceChildrenWithTrustedHTML(remove, TRASH_ICON);
  remove.addEventListener("click", () => deleteLens(lens.id));
  actions.append(showButton, shareButton, orderActions, optionsBtn, remove);
  header.append(actions);
  card.append(header);

  const selectorSection = document.createElement("div");
  selectorSection.className = "selector-section";
  const selectorHeading = document.createElement("p");
  selectorHeading.className = "selector-heading";
  selectorHeading.textContent = "Shows";
  const chips = document.createElement("span");
  chips.className = "group-chips shows-zone";
  makeDropTarget(chips, "group", (title) => addSelectorToLens(lens.id, { type: "title", value: title }));
  for (const selector of lens.groupSelectors) {
    chips.append(selector.type === "glob" ? makePatternChip(lens.id, selector) : makeChip(lens.id, selector));
  }
  const groupListId = "firefox-groups-lens-" + index;
  const containerListId = "firefox-containers-lens-" + index;
  const typeSelect = document.createElement("select");
  typeSelect.className = "group-chip-type";
  typeSelect.setAttribute("aria-label", `Selector type for ${lens.name}`);
  for (const option of [
    ["title", "Group"],
    ["glob", "Pattern"],
    ["container", "Container"],
    ["color", "Color"],
    ["regex", "Regex"],
    ["urlHost", "URL host"],
  ]) {
    const element = document.createElement("option");
    element.value = option[0];
    element.textContent = option[1];
    typeSelect.appendChild(element);
  }
  const input = document.createElement("input");
  input.type = "text";
  input.className = "group-chip-input";
  input.setAttribute("list", groupListId);
  input.autocomplete = "off";
  input.setAttribute("aria-label", `Add a selector to ${lens.name}`);
  input.placeholder = "+ add group\u2026";
  const validation = document.createElement("p");
  validation.className = "selector-validation";
  validation.id = `selector-validation-${index}`;
  validation.setAttribute("role", "status");
  input.setAttribute("aria-describedby", validation.id);
  const updateSelectorInput = () => {
    input.setCustomValidity("");
    validation.textContent = "";
    input.removeAttribute("aria-invalid");
    if (typeSelect.value === "container") {
      input.setAttribute("list", containerListId);
      input.placeholder = "+ add container\u2026";
    } else if (typeSelect.value === "title" || typeSelect.value === "glob") {
      input.setAttribute("list", groupListId);
      input.placeholder = typeSelect.value === "glob" ? "+ add pattern\u2026" : "+ add group\u2026";
    } else {
      input.removeAttribute("list");
      input.placeholder = { color: "blue", regex: "^Client .*", urlHost: "github.com" }[typeSelect.value];
    }
    input.maxLength = typeSelect.value === "regex" ? 128 : 512;
  };
  typeSelect.addEventListener("change", updateSelectorInput);
  input.addEventListener("input", () => {
    input.setCustomValidity("");
    input.removeAttribute("aria-invalid");
    validation.textContent = "";
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      const selector = selectorFromTypedInput(typeSelect.value, input.value);
      const error = selectorValidationError(typeSelect.value, input.value.trim());
      if (error) {
        input.setCustomValidity(error);
        input.setAttribute("aria-invalid", "true");
        validation.textContent = error;
        return;
      }
      if (selector) {
        addSelectorToLens(lens.id, selector);
      }
    } else if (event.key === "Escape") {
      input.value = "";
      input.blur();
    }
  });
  chips.append(typeSelect, input);
  selectorSection.append(selectorHeading, chips);
  selectorSection.append(validation);
  selectorSection.append(makeRowDatalist(groupListId, lensSelectorValues(lens, "title")));
  selectorSection.append(makeContainerDatalist(containerListId, lensSelectorValues(lens, "container")));

  const panel = document.createElement("div");
  panel.className = "row-options";
  panel.hidden = !optionsOpen;
  const hint = document.createElement("p");
  hint.className = "pattern-hint";
  hint.textContent = "Patterns: * = any text, ? = one character. Regex: up to 128 characters; literals, classes, anchors, or one .* only. URL host matches an exact hostname.";
  panel.append(hint, makeLensStyleEditor(lens), makeScheduleEditor(lens), makeCalendarPatternEditor(lens));
  selectorSection.append(panel);
  card.append(selectorSection);
  card.append(makeSnapshotControls(lens));

  optionsBtn.addEventListener("click", () => {
    const open = !expandedLensRows.has(lens.id);
    if (open) {
      expandedLensRows.add(lens.id);
    } else {
      expandedLensRows.delete(lens.id);
    }
    render();
  });

  if (lens.id === activeAdderId) {
    window.setTimeout(() => {
      const nextInput = document.querySelector(`.lens-card[data-lens-id="${lens.id}"] .group-chip-input`);
      if (nextInput) nextInput.focus();
      activeAdderId = null;
    }, 0);
  }
  return card;
}

function renderMigrationSummary() {
  const summary = document.getElementById("migration-summary");
  if (!summary) return;
  if (!state.legacyFocusMappingsBackup) {
    summary.hidden = true;
    summary.textContent = "";
    return;
  }
  const count = Object.keys(state.legacyFocusMappingsBackup).length;
  summary.textContent = `Imported ${count} ${count === 1 ? "lens" : "lenses"} from your previous Apple Focus mappings.`;
  summary.hidden = false;
}

function currentGroupSavedIn(group) {
  if (Array.isArray(group.savedIn)) {
    return group.savedIn;
  }
  return state.lenses
    .filter((lens) => lens.groupSelectors.some((selector) => selectorMatchesTitle(selector, group.title)))
    .map((lens) => lens.name);
}

function makeGroupPaletteChip(group) {
  const chip = document.createElement("span");
  chip.className = "palette-chip group-palette-chip";
  const label = document.createElement("span");
  label.textContent = group.title || "Untitled group";
  const savedIn = currentGroupSavedIn(group);
  const meta = document.createElement("span");
  meta.className = "palette-chip-meta";
  meta.textContent = savedIn.length === 0
    ? "unused"
    : `in ${savedIn.length} ${savedIn.length === 1 ? "lens" : "lenses"}`;
  chip.append(label, meta);
  makeDraggable(chip, { type: "group", value: group.title });
  return chip;
}

function renderGroupPalette() {
  const section = document.createElement("section");
  section.className = "lens-palette";
  const heading = document.createElement("p");
  heading.className = "strip-heading";
  heading.textContent = "Tab groups — drag onto a lens, or use \u201c+ add group\u201d:";
  section.append(heading);
  if (state.currentGroups.length === 0) {
    const empty = document.createElement("p");
    empty.className = "field-hint";
    empty.textContent = "No tab groups in this window yet. Create one in Firefox or use Organize tabs in the toolbar, then add it to a lens.";
    section.append(empty);
    return section;
  }
  const chips = document.createElement("div");
  chips.className = "group-chips";
  for (const group of state.currentGroups) {
    chips.append(makeGroupPaletteChip(group));
  }
  section.append(chips);
  return section;
}

function makeFocusPaletteChip(focusId) {
  const entry = focusCatalogEntry(focusId);
  const chip = document.createElement("span");
  chip.className = "palette-chip focus-palette-chip";
  chip.append(makeFocusIcon(entry.icon, entry.color));
  const label = document.createElement("span");
  label.textContent = entry.name;
  chip.append(label);
  makeDraggable(chip, { type: "focus", value: focusId });
  return chip;
}

function renderFocusStrip() {
  if (!focusUiGated()) {
    return null;
  }
  const section = document.createElement("section");
  section.className = "focus-strip";
  const heading = document.createElement("p");
  heading.className = "strip-heading";
  heading.append(document.createTextNode("macOS Focus · not yet linked"));
  const helper = document.createElement("span");
  helper.className = `helper-status ${state.connectionState}`.trim();
  helper.textContent = helperStatusText();
  heading.append(helper);
  const pairing = document.createElement("span");
  pairing.className = `helper-status ${busPairingStatusClass()}`;
  pairing.textContent = busPairingStatusText();
  heading.append(pairing);
  section.append(heading);

  const ids = unlinkedFocusIds();
  if (ids.length === 0) {
    const empty = document.createElement("p");
    empty.className = "field-hint";
    empty.textContent = sortedFocusIds().length === 0 ? "No Focus modes detected yet." : "All detected Focus modes are linked.";
    section.append(empty);
    return section;
  }
  const chips = document.createElement("div");
  chips.className = "group-chips";
  for (const id of ids) {
    chips.append(makeFocusPaletteChip(id));
  }
  section.append(chips);
  return section;
}

function renderEmptyLenses() {
  const empty = document.createElement("div");
  empty.className = "lens-empty";
  const title = document.createElement("strong");
  title.textContent = "No lenses yet.";
  const copy = document.createElement("p");
  copy.textContent = "A lens shows only the tab groups you pick. To start, create a tab group in Firefox (or use Organize tabs in the toolbar), then add it to a lens.";
  const pointer = document.createElement("p");
  pointer.textContent = "Use + New lens or Save current groups above to get started.";
  empty.append(title, copy, pointer);
  return empty;
}

function activeViewLabel() {
  if (!state.activeView || state.activeView.kind !== "lens") {
    return "All groups";
  }
  const lens = findLens(state.activeView.lensId);
  return lens ? lens.name : "Unknown lens";
}

function renderActiveViewSummary() {
  const summary = document.createElement("div");
  summary.className = "active-view-summary";
  const label = document.createElement("span");
  label.textContent = `Showing: ${activeViewLabel()}`;
  const showAll = document.createElement("button");
  showAll.type = "button";
  showAll.className = "secondary show-all-groups";
  showAll.textContent = "Show all groups";
  showAll.disabled = !state.activeView || state.activeView.kind !== "lens";
  showAll.addEventListener("click", () => {
    activateLensView({ kind: "all" }).catch((error) => {
      console.error("Show all groups failed:", error);
      setStatus("Switch failed. See extension console.", "error");
    });
  });
  summary.append(label, showAll);
  return summary;
}

function applyLensStateSnapshot(lensState) {
  if (!isRecord(lensState)) {
    return;
  }
  if (isRecord(lensState.activeView)) {
    state.activeView = lensState.activeView;
  }
  if (isRecord(lensState.lastActivation)) {
    state.lastActivation = lensState.lastActivation;
  }
  if (Array.isArray(lensState.currentGroups)) {
    const liveGroups = normalizeCurrentGroups(lensState.currentGroups);
    const liveCounts = {};
    for (const group of liveGroups) {
      liveCounts[group.title] = (liveCounts[group.title] || 0) + 1;
    }
    state.currentGroups = liveGroups;
    state.firefoxGroupTitles = uniqueSortedTitlesFromValues(Object.keys(liveCounts));
    state.firefoxGroupTitleCounts = liveCounts;
  }
  mergeLensStateSummaries(lensState.lenses);
}

async function refreshLensState(windowId = state.windowId) {
  const resolvedWindowId = windowId === undefined ? await currentWindowId() : windowId;
  state.windowId = resolvedWindowId;
  const lensState = await requestLensState(resolvedWindowId);
  applyLensStateSnapshot(lensState);
  render();
}

async function activateLensView(view) {
  const windowId = state.windowId === undefined ? await currentWindowId() : state.windowId;
  state.windowId = windowId;
  state.activeView = view;
  render();
  const result = await sendToBackground({ type: "lens-activate", windowId, view });
  if (!result || result.ok !== true) {
    await refreshLensState(windowId);
    throw new Error("Lens activation was not applied.");
  }
  await refreshLensState(windowId);
  setStatus(view.kind === "all" ? "Showing all groups." : "Showing lens.", "ok");
}

function renderLenses() {
  const list = document.getElementById("lenses-list");
  if (!list) return;
  renderMigrationSummary();
  if (state.lenses.length === 0) {
    list.replaceChildren(renderEmptyLenses());
    return;
  }
  const rows = document.createElement("div");
  rows.className = "lens-rows";
  rows.replaceChildren(...state.lenses.map((lens, index) => renderLensCard(lens, index)));
  const children = [renderActiveViewSummary(), rows, renderGroupPalette()];
  const focusStrip = renderFocusStrip();
  if (focusStrip) {
    children.push(focusStrip);
  }
  list.replaceChildren(...children);
}

function defaultWindowLensName() {
  const activeGroup = state.currentGroups.find((group) => group.active);
  return activeGroup ? activeGroup.title : "Window lens";
}

async function saveWindowAsLens() {
  const cleanName = defaultWindowLensName();
  const color = nextLensColor();
  const windowId = state.windowId === undefined ? await currentWindowId() : state.windowId;
  state.windowId = windowId;
  const response = await browser.runtime.sendMessage({
    type: "lens-save",
    windowId,
    source: "window",
    name: cleanName,
    color,
  });
  if (isRecord(response) && isRecord(response.lens)) {
    const lens = normalizeLens({ ...response.lens, color: response.lens.color || color });
    if (lens) {
      pendingNameEditId = lens.id;
      state.lenses = normalizeLenses([...state.lenses.filter((existing) => existing.id !== lens.id), lens]);
      render();
    }
  }
  setStatus("Saved current window as a lens.", "ok");
}

async function createEmptyLens() {
  const name = provisionalDefaultName();
  const color = nextLensColor();
  const response = await browser.runtime.sendMessage({
    type: "lens-save",
    source: "empty",
    name,
    color,
  });
  if (isRecord(response) && isRecord(response.lens)) {
    const lens = normalizeLens({ ...response.lens, color: response.lens.color || color });
    if (lens) {
      pendingNameEditId = lens.id;
      untouchedDefaultLensIds.add(lens.id);
      state.lenses = normalizeLenses([...state.lenses.filter((existing) => existing.id !== lens.id), lens]);
      render();
    }
  }
  setStatus("Created a new lens.", "ok");
}

function showDeletedLensUndo(deletedLens, originalIndex) {
  clearStatusUndoTimer();
  const status = document.getElementById("status");
  const undo = document.createElement("button");
  undo.type = "button";
  undo.className = "status-undo";
  undo.textContent = "Undo";
  undo.addEventListener("click", () => {
    clearStatusUndoTimer();
    undo.disabled = true;
    restoreDeletedLens(deletedLens, originalIndex).catch((error) => {
      console.error("Lens restore failed:", error);
      setStatus("Restore failed. See extension console.", "error");
    });
  });
  status.className = "ok";
  status.replaceChildren(document.createTextNode(`Deleted ${deletedLens.name} \u00b7 `), undo);
  statusUndoTimer = window.setTimeout(() => {
    if (status.contains(undo)) {
      status.replaceChildren();
      status.className = "";
    }
    statusUndoTimer = null;
  }, 6000);
}

async function restoreDeletedLens(deletedLens, originalIndex) {
  const response = await browser.runtime.sendMessage({
    type: "lens-save",
    source: "empty",
    name: deletedLens.name,
    color: deletedLens.color,
  });
  if (!isRecord(response) || !isRecord(response.lens) || typeof response.lens.id !== "string") {
    throw new Error("Lens restore save failed");
  }
  const lensId = response.lens.id;
  const patch = {
    icon: deletedLens.icon,
    color: deletedLens.color,
    groupSelectors: deletedLens.groupSelectors.map((selector) => ({ ...selector })),
  };
  if (deletedLens.triggers.calendarPatterns.length > 0) {
    patch.triggers = { calendarPatterns: [...deletedLens.triggers.calendarPatterns] };
  }
  await browser.runtime.sendMessage({ type: "lens-update", lensId, patch });
  let restored = normalizeLens({
    ...response.lens,
    ...patch,
    triggers: { appleFocusIds: [], calendarPatterns: [...deletedLens.triggers.calendarPatterns] },
  });
  if (restored) {
    state.lenses = normalizeLenses([...state.lenses.filter((lens) => lens.id !== lensId), restored]);
  }
  for (const focusId of deletedLens.triggers.appleFocusIds) {
    await browser.runtime.sendMessage({ type: "lens-link-focus", lensId, focusId });
    restored = replaceLensInState(lensId, {
      triggers: {
        ...((restored && restored.triggers) || { calendarPatterns: [] }),
        appleFocusIds: [...((restored && restored.triggers.appleFocusIds) || []), focusId],
      },
    });
  }
  const orderedIds = state.lenses.map((lens) => lens.id).filter((id) => id !== lensId);
  orderedIds.splice(Math.max(0, Math.min(originalIndex, orderedIds.length)), 0, lensId);
  await browser.runtime.sendMessage({ type: "lens-reorder", orderedIds });
  const byId = new Map(state.lenses.map((lens) => [lens.id, lens]));
  state.lenses = orderedIds.map((id) => byId.get(id)).filter(Boolean);
  await refreshLensState();
  setStatus(`Restored ${deletedLens.name}.`, "ok");
}

async function deleteLens(lensId) {
  const lens = findLens(lensId);
  if (!lens) return;
  const originalIndex = state.lenses.findIndex((existing) => existing.id === lensId);
  const deletedLens = cloneLensForRestore(lens);
  state.lenses = state.lenses.filter((existing) => existing.id !== lensId);
  untouchedDefaultLensIds.delete(lensId);
  expandedLensRows.delete(lensId);
  if (activeFocusPickerId === lensId) activeFocusPickerId = null;
  if (openIconEditorId === lensId) openIconEditorId = null;
  render();
  await browser.runtime.sendMessage({ type: "lens-delete", lensId });
  showDeletedLensUndo(deletedLens, originalIndex);
}

function formatValue(value) {
  return value === null || value === undefined || value === "" ? "—" : value;
}

function formatList(values) {
  return values.length > 0 ? values.join(", ") : "—";
}

function formatRelativeTime(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) {
    return "unknown time";
  }
  const elapsedSeconds = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (elapsedSeconds < 5) {
    return "just now";
  }
  if (elapsedSeconds < 60) {
    return `${elapsedSeconds}s ago`;
  }
  const elapsedMinutes = Math.floor(elapsedSeconds / 60);
  if (elapsedMinutes < 60) {
    return `${elapsedMinutes}m ago`;
  }
  return `${Math.floor(elapsedMinutes / 60)}h ago`;
}
function viewName(view) {
  if (!isRecord(view) || view.kind === "all") return "All groups";
  if (view.kind === "lens") {
    const lens = findLens(view.lensId);
    return lens ? lens.name : "Deleted lens";
  }
  return "View";
}

function usageDateKey(timestamp) {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function usageWeekKey(timestamp) {
  const date = new Date(timestamp);
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() - (date.getDay() + 6) % 7);
  return usageDateKey(date.getTime());
}

function aggregateUsageInsights(history, activeView, lastActivation, now = Date.now()) {
  const result = { totalMs: 0, sessionCount: 0, ongoing: false, perLens: [], perTrigger: [], perDay: [], perWeek: [] };
  if (!Number.isFinite(now)) return result;
  const entries = normalizeFocusSessionHistory(history).map((entry) => ({ ...entry, endedAt: Math.min(entry.endedAt, now) }));
  if (isRecord(lastActivation) && Number.isFinite(lastActivation.at) && lastActivation.at <= now && isRecord(activeView)) {
    const completedUntil = entries.reduce((end, entry) => Math.max(end, entry.endedAt >= entry.startedAt ? entry.endedAt : 0), 0);
    entries.push({ view: activeView, trigger: lastActivation.trigger || "manual", startedAt: Math.max(lastActivation.at, completedUntil), endedAt: now, ongoing: true });
  }
  entries.sort((a, b) => a.startedAt - b.startedAt || a.endedAt - b.endedAt || Number(Boolean(a.ongoing)) - Number(Boolean(b.ongoing)));
  const lenses = new Map();
  const triggers = new Map();
  const days = new Map();
  const weeks = new Map();
  const add = (map, key, ms, count, extra = {}) => {
    const bucket = map.get(key) || { key, totalMs: 0, count: 0, ...extra };
    bucket.totalMs += ms;
    bucket.count += count;
    map.set(key, bucket);
  };
  // One global active view means overlapping stored intervals must count once.
  let coveredUntil = -Infinity;
  for (const entry of entries) {
    const start = Math.max(0, entry.startedAt, coveredUntil);
    const end = entry.endedAt;
    if (end <= start) continue;
    coveredUntil = end;
    const duration = end - start;
    result.totalMs += duration;
    result.sessionCount += 1;
    result.ongoing ||= Boolean(entry.ongoing);
    const view = entry.view;
    const key = view.kind === "lens" ? `lens:${view.lensId}` : view.kind === "all" ? "all" : `view:${view.label || view.kind}`;
    add(lenses, key, duration, 1, { view });
    add(triggers, entry.trigger, duration, 1);
    let cursor = start;
    while (cursor < end) {
      const nextDay = new Date(cursor);
      nextDay.setHours(24, 0, 0, 0);
      const boundary = Math.min(end, nextDay.getTime());
      add(days, usageDateKey(cursor), boundary - cursor, cursor === start ? 1 : 0);
      add(weeks, usageWeekKey(cursor), boundary - cursor, cursor === start ? 1 : 0);
      cursor = boundary;
    }
  }
  result.perLens = [...lenses.values()].sort((a, b) => b.totalMs - a.totalMs);
  result.perTrigger = [...triggers.values()].sort((a, b) => b.totalMs - a.totalMs);
  result.perDay = [...days.values()].sort((a, b) => a.key.localeCompare(b.key));
  result.perWeek = [...weeks.values()].sort((a, b) => a.key.localeCompare(b.key));
  return result;
}

function formatUsageDuration(ms) {
  const minutes = Math.floor(Math.max(0, ms) / 60000);
  if (minutes === 0) return "<1 min";
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)}h ${minutes % 60} min`;
}

function renderUsageInsights() {
  const container = document.getElementById("usage-insights");
  if (!container) return;
  container.textContent = "";
  const insights = aggregateUsageInsights(state.focusSessionHistory, state.historyActiveView, state.lastActivation);
  const heading = document.createElement("h3");
  heading.textContent = "Usage insights";
  const summary = document.createElement("p");
  summary.className = "summary";
  summary.textContent = insights.totalMs > 0
    ? `${formatUsageDuration(insights.totalMs)} total · ${insights.sessionCount} sessions${insights.ongoing ? " · includes the current session" : ""}`
    : "No focus time recorded yet.";
  container.append(heading, summary);
  const manualMs = insights.perTrigger.filter((entry) => entry.key === "manual" || entry.key === "timed").reduce((sum, entry) => sum + entry.totalMs, 0);
  if (insights.totalMs > 0) {
    const share = document.createElement("p");
    share.className = "muted";
    share.textContent = `Manual and timed: ${Math.round(manualMs / insights.totalMs * 100)}% · Automation: ${Math.round((insights.totalMs - manualMs) / insights.totalMs * 100)}%`;
    container.append(share);
  }
  const grid = document.createElement("div");
  grid.className = "insights-grid";
  for (const [title, rows, label] of [
    ["Time per lens", insights.perLens, (row) => viewName(row.view)],
    ["Trigger source", insights.perTrigger, (row) => row.key],
    ["Daily trend", insights.perDay.slice(-14), (row) => row.key],
    ["Weekly trend", insights.perWeek.slice(-8), (row) => `Week of ${row.key}`],
  ]) {
    const section = document.createElement("section");
    const caption = document.createElement("h4");
    caption.textContent = title;
    const list = document.createElement("ul");
    list.className = "insights-list";
    const maxMs = Math.max(1, ...rows.map((row) => row.totalMs));
    for (const row of rows) {
      const item = document.createElement("li");
      const text = document.createElement("span");
      text.textContent = `${label(row)} · ${formatUsageDuration(row.totalMs)} · ${row.count} starts`;
      const bar = document.createElement("progress");
      bar.max = maxMs;
      bar.value = row.totalMs;
      bar.setAttribute("aria-label", `${label(row)}: ${formatUsageDuration(row.totalMs)}`);
      item.append(text, bar);
      list.append(item);
    }
    section.append(caption, list);
    grid.append(section);
  }
  const note = document.createElement("p");
  note.className = "muted";
  note.textContent = "Stored history only. Daily totals use local time; weeks start on Monday. Each interval counts once.";
  container.append(grid, note);
}

function renderActivity() {
  renderUsageInsights();
  const summary = document.getElementById("activity-summary");
  const list = document.getElementById("activity-list");
  if (!summary || !list) return;
  list.textContent = "";
  const sessions = state.focusSessionHistory.slice(-10).reverse();
  if (sessions.length === 0) {
    summary.textContent = "No sessions yet.";
    return;
  }
  summary.textContent = `${state.focusSessionHistory.length} completed session${state.focusSessionHistory.length === 1 ? "" : "s"} recorded.`;
  for (const session of sessions) {
    const item = document.createElement("li");
    item.textContent = `${viewName(session.view)} — ${formatUsageDuration(session.endedAt - session.startedAt)} via ${session.trigger}`;
    list.append(item);
  }
}

function exportSettings() {
  const payload = {
    schemaVersion: 2,
    exportedAt: new Date().toISOString(),
    lenses: state.lenses,
    activeView: state.activeView,
    automationFallback: state.automationFallback,
    lensSchedules: state.lensSchedules,
    tabSearchShortcut: state.tabSearchShortcut,
    aiGroupingPrompt: state.aiGroupingPrompt,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `tab-lens-settings-${new Date().toISOString().slice(0, 10)}.json`;
  link.click();
  URL.revokeObjectURL(url);
  showToast("Settings exported.", "success");
}

async function importSettingsFile(file) {
  if (!file) return;
  const text = await file.text();
  const parsed = JSON.parse(text);
  if (!isRecord(parsed)) throw new Error("Invalid settings file");
  const values = {};
  const importedLenses = hasOwn(parsed, "lenses") ? normalizeLenses(parsed.lenses) : null;
  if (importedLenses) values.lenses = importedLenses;
  // A view referencing a lens the backup does not contain would leave Tabloupe
  // stuck on a phantom lens whose activation always fails.
  const lensIds = new Set((importedLenses || state.lenses).map((lens) => lens.id));
  const importedView = (view) => {
    if (!isRecord(view)) return null;
    if (view.kind === "lens" && typeof view.lensId === "string" && lensIds.has(view.lensId)) {
      return { kind: "lens", lensId: view.lensId };
    }
    return { kind: "all" };
  };
  if (hasOwn(parsed, "activeView")) {
    const view = importedView(parsed.activeView);
    if (view) values.activeView = view;
  }
  if (hasOwn(parsed, "automationFallback")) {
    const view = importedView(parsed.automationFallback);
    if (view) values.automationFallback = view;
  }
  if (hasOwn(parsed, "lensSchedules")) values.lensSchedules = normalizeLensSchedules(parsed.lensSchedules);
  if (hasOwn(parsed, "tabSearchShortcut")) values.tabSearchShortcut = normalizeShortcut(parsed.tabSearchShortcut);
  if (hasOwn(parsed, "aiGroupingPrompt")) values.aiGroupingPrompt = normalizeGroupingPrompt(parsed.aiGroupingPrompt);
  await browser.storage.local.set(values);
  await loadAll();
  if (hasOwn(parsed, "aiProvider")) {
    showToast("Settings imported. AI provider settings are managed in AI tab grouping and are not imported.", "success");
  } else {
    showToast("Settings imported.", "success");
  }
}


function renderDiagnostics() {
  const connection = document.getElementById("diag-connection");
  const connected = state.connectionState === "connected";
  connection.textContent = helperStatusText();
  connection.classList.toggle("diag-ok", connected);
  connection.classList.toggle("diag-warn", !connected);

  const lastError = document.getElementById("diag-last-error");
  if (state.lastError) {
    lastError.textContent = `${state.lastError.message} (${formatRelativeTime(state.lastError.at)})`;
    lastError.classList.add("diag-warn");
  } else {
    lastError.textContent = "None";
    lastError.classList.remove("diag-warn");
  }

  const updateFailures = document.getElementById("diag-update-failures");
  if (state.updateFailures.length > 0) {
    updateFailures.textContent = state.updateFailures.join(", ");
    updateFailures.classList.add("diag-warn");
  } else {
    updateFailures.textContent = "None";
    updateFailures.classList.remove("diag-warn");
  }

  const lastTriggerId = state.lastActivation && typeof state.lastActivation.triggerId === "string"
    ? state.lastActivation.triggerId
    : state.lastFocusSeen;
  const lastAction = state.lastActivation && typeof state.lastActivation.trigger === "string"
    ? `${state.lastActivation.trigger}${typeof state.lastActivation.at === "number" ? ` (${formatRelativeTime(state.lastActivation.at)})` : ""}`
    : state.lastAction;
  document.getElementById("diag-last-focus").textContent = formatValue(lastTriggerId);
  document.getElementById("diag-last-action").textContent = formatValue(lastAction);
  document.getElementById("diag-current-groups").textContent = formatList(state.firefoxGroupTitles);
  document.getElementById("diag-group-titles").textContent = formatList(state.groupTitles);

  const details = [];
  if (state.unmappedFocusId) {
    details.push(`unmapped trigger ID: ${state.unmappedFocusId}`);
  }
  if (state.missingGroup) {
    details.push(`missing group: ${state.missingGroup}`);
  }
  if (state.emptyGroup) {
    details.push(`empty group: ${state.emptyGroup}`);
  }
  if (state.expandedGroups.length > 0) {
    details.push(`expanded: ${state.expandedGroups.join(", ")}`);
  }
  if (state.collapsedGroups.length > 0) {
    details.push(`collapsed: ${state.collapsedGroups.join(", ")}`);
  }
  if (state.updateFailures.length > 0) {
    details.push(`failed updates: ${state.updateFailures.join(", ")}`);
  }
  document.getElementById("diag-action-details").textContent = details.length > 0 ? details.join("; ") : "—";
}


function applyPendingFocus() {
  if (!pendingNameEditId) return;
  const input = document.querySelector(`.lens-card[data-lens-id="${pendingNameEditId}"] .lens-name-input`);
  if (input && document.activeElement !== input) {
    input.focus();
    input.select();
  }
}

function render() {
  renderLenses();
  renderSyncSettings();
  renderDiagnostics();
  renderActivity();
  renderShortcuts();
  renderPerformanceSettings();
  renderAutomationSettings();
  applyPendingFocus();
}

function reservedHintEl(commandName) {
  if (commandName === "search-tabs") return document.getElementById("shortcut-reserved-hint");
  return document.querySelector(`.shortcut-binding[data-command="${commandName}"] .shortcut-reserved-hint`);
}

function updateReservedHint(el, commandShortcut) {
  if (!el) return;
  const warning = reservedShortcutWarning(commandShortcut);
  el.textContent = warning;
  el.hidden = !warning;
}

function renderShortcut() {
  const button = document.getElementById("shortcut-record");
  if (!button) return;
  if (recordingCommand === "search-tabs") {
    button.textContent = "Press a shortcut\u2026";
    button.classList.add("recording");
    return;
  }
  button.classList.remove("recording");
  button.textContent = formatShortcut(state.tabSearchShortcut);
  const commandShortcut = state.tabSearchShortcut ? shortcutToCommandFormat(state.tabSearchShortcut, IS_MAC) : "";
  updateReservedHint(reservedHintEl("search-tabs"), commandShortcut || "");
  renderSearchTabsBindingWarning();
}

// Import, Sync, or a refused command write can leave the browser binding
// different from the in-page one; say so until the two agree again. A
// disabled in-page shortcut pairs with the manifest default (Options Clear).
function searchTabsBindingWarning() {
  if (!hasCommandsApi() || !hasOwn(state.commandShortcuts, "search-tabs")) return "";
  const cleared = state.tabSearchShortcut === null;
  const expected = cleared
    ? shortcutToCommandFormat(DEFAULT_TAB_SEARCH_SHORTCUT, IS_MAC)
    : shortcutToCommandFormat(state.tabSearchShortcut, IS_MAC, { extendedFunctionKeys: true });
  if (!expected) return "";
  const browserShortcut = state.commandShortcuts["search-tabs"];
  if (canonicalCommandShortcut(browserShortcut, IS_MAC) === canonicalCommandShortcut(expected, IS_MAC)) return "";
  const shown = formatCommandShortcut(browserShortcut, IS_MAC);
  const duplicateCommand = findDuplicateCommand(expected, "search-tabs");
  if (cleared) {
    const reason = duplicateCommand ? ` because "${commandDisplayLabel(duplicateCommand)}" uses the default key` : "";
    return `The browser shortcut is still ${shown}${reason}. Change it in about:addons.`;
  }
  if (duplicateCommand) {
    return `Already used by "${commandDisplayLabel(duplicateCommand)}". The browser shortcut was not changed.`;
  }
  return `The browser shortcut is ${shown}. Change it in about:addons to match.`;
}

function renderSearchTabsBindingWarning() {
  const el = document.getElementById("shortcut-binding-warning");
  if (!el) return;
  const warning = searchTabsBindingWarning();
  el.textContent = warning;
  el.hidden = !warning;
}

function recorderButtonFor(commandName) {
  return document.querySelector(`.shortcut-binding[data-command="${commandName}"] .shortcut-input`);
}

function renderCommandRow(commandName) {
  const button = recorderButtonFor(commandName);
  if (!button) return;
  if (recordingCommand === commandName) {
    button.textContent = "Press a shortcut\u2026";
    button.classList.add("recording");
    return;
  }
  button.classList.remove("recording");
  const commandShortcut = state.commandShortcuts[commandName] || "";
  button.textContent = formatCommandShortcut(commandShortcut, IS_MAC);
  updateReservedHint(reservedHintEl(commandName), commandShortcut);
}

function buildLensShortcutRow(lens, index) {
  const commandName = `activate-lens-${index + 1}`;
  const binding = document.createElement("div");
  binding.className = "shortcut-binding";
  binding.dataset.command = commandName;

  const row = document.createElement("div");
  row.className = "shortcut-binding-row";

  const labelWrap = document.createElement("div");
  labelWrap.className = "shortcut-binding-label";
  const title = document.createElement("span");
  title.className = "shortcut-binding-title";
  title.textContent = `Activate \u201c${lens.name}\u201d`;
  labelWrap.append(title);

  const controls = document.createElement("div");
  controls.className = "shortcut-row";
  const record = document.createElement("button");
  record.type = "button";
  record.className = "shortcut-input";
  if (recordingCommand === commandName) {
    record.textContent = "Press a shortcut\u2026";
    record.classList.add("recording");
  } else {
    record.textContent = formatCommandShortcut(state.commandShortcuts[commandName] || "", IS_MAC);
  }
  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = "secondary shortcut-clear-btn";
  clear.textContent = "Clear";
  controls.append(record, clear);

  row.append(labelWrap, controls);

  const error = document.createElement("p");
  error.className = "shortcut-error";
  error.setAttribute("role", "status");
  error.setAttribute("aria-live", "polite");

  const hint = document.createElement("p");
  hint.className = "shortcut-reserved-hint";
  hint.hidden = true;
  updateReservedHint(hint, state.commandShortcuts[commandName] || "");

  binding.append(row, error, hint);
  return binding;
}

function renderLensShortcuts() {
  const list = document.getElementById("lens-shortcut-list");
  if (!list) return;
  const lenses = state.lenses.slice(0, 9);
  if (lenses.length === 0) {
    const empty = document.createElement("p");
    empty.className = "shortcut-empty";
    empty.textContent = "Save a lens to bind activation shortcuts.";
    list.replaceChildren(empty);
    return;
  }
  list.replaceChildren(...lenses.map((lens, index) => buildLensShortcutRow(lens, index)));
}

function renderShortcuts() {
  renderShortcut();
  renderCommandRow("show-all-groups");
  renderCommandRow("cycle-lens-next");
  renderCommandRow("cycle-lens-prev");
  renderLensShortcuts();
}

function renderPerformanceSettings() {
  const checkbox = document.getElementById("discard-collapsed-tabs");
  if (checkbox) {
    checkbox.checked = state.discardCollapsedTabs === true;
  }
}

function renderSyncSettings() {
  const checkbox = document.getElementById("sync-lenses");
  if (checkbox) {
    checkbox.checked = state.syncLenses === true;
  }
  const error = document.getElementById("sync-last-error");
  if (!error) return;
  if (state.syncLastError) {
    error.hidden = false;
    error.textContent = `Sync issue: ${state.syncLastError}`;
  } else {
    error.hidden = true;
    error.textContent = "";
  }
}

async function persistSyncLenses(enabled) {
  await browser.storage.local.set({ syncLenses: enabled });
  state.syncLenses = enabled;
  renderSyncSettings();
}

async function persistDiscardCollapsedTabs(enabled) {
  await browser.storage.local.set({ discardCollapsedTabs: enabled });
  state.discardCollapsedTabs = enabled;
  renderPerformanceSettings();
}

function setShortcutStatus(message, kind = "") {
  const status = document.getElementById("shortcut-status");
  if (!status) return;
  status.textContent = message;
  status.className = kind;
}

function hasCommandsApi() {
  return typeof browser !== "undefined" && !!browser.commands && typeof browser.commands.update === "function";
}

function commandUpdateErrorText(error) {
  const message = error && error.message ? error.message : "";
  return message ? `Couldn't set that shortcut: ${message}` : "Couldn't set that shortcut. Try another combination.";
}

function shortcutErrorEl(commandName) {
  return document.querySelector(`.shortcut-binding[data-command="${commandName}"] .shortcut-error`);
}

function showRowError(commandName, message) {
  if (commandName === "search-tabs") {
    setShortcutStatus(message, "error");
    return;
  }
  const el = shortcutErrorEl(commandName);
  if (el) {
    el.textContent = message;
    el.classList.add("is-error");
  }
}

function clearRowError(commandName) {
  if (commandName === "search-tabs") {
    setShortcutStatus("", "");
    return;
  }
  const el = shortcutErrorEl(commandName);
  if (el) {
    el.textContent = "";
    el.classList.remove("is-error");
  }
}

function renderRecorderButton(commandName) {
  if (commandName === "search-tabs") {
    renderShortcut();
  } else {
    renderCommandRow(commandName);
  }
}

function startRecordingRow(commandName, button) {
  recordingCommand = commandName;
  recordingButton = button;
  clearRowError(commandName);
  button.textContent = "Press a shortcut\u2026";
  button.classList.add("recording");
  button.focus();
  if (commandName === "search-tabs") {
    setShortcutStatus("Recording\u2026 press your keys, or Esc to cancel.");
  }
}

function stopRecording() {
  const commandName = recordingCommand;
  recordingCommand = null;
  recordingButton = null;
  if (commandName) renderRecorderButton(commandName);
}

function onShortcutListClick(event) {
  const recordBtn = event.target.closest(".shortcut-input");
  if (recordBtn) {
    const row = recordBtn.closest(".shortcut-binding");
    if (row && row.dataset.command) startRecordingRow(row.dataset.command, recordBtn);
    return;
  }
  const clearBtn = event.target.closest(".shortcut-clear-btn");
  if (clearBtn) {
    const row = clearBtn.closest(".shortcut-binding");
    if (row && row.dataset.command) clearShortcutRow(row.dataset.command);
  }
}

function onShortcutListKeydown(event) {
  if (!recordingCommand || !recordingButton) return;
  if (event.target.closest(".shortcut-input") !== recordingButton) return;
  handleRecorderKeydown(event, recordingCommand);
}

function handleRecorderKeydown(event, commandName) {
  event.preventDefault();
  event.stopPropagation();
  const key = event.key;
  if (key === "Escape") {
    stopRecording();
    if (commandName === "search-tabs") setShortcutStatus("Cancelled", "");
    return;
  }
  if (key === "Control" || key === "Alt" || key === "Shift" || key === "Meta" || key === "OS") {
    return; // wait for the non-modifier key
  }
  const combo = {
    ctrl: event.ctrlKey,
    alt: event.altKey,
    shift: event.shiftKey,
    meta: event.metaKey,
    key: key.length === 1 ? key.toLowerCase() : key,
  };
  const commandShortcut = shortcutToCommandFormat(combo, IS_MAC);
  if (commandShortcut === null) {
    showRowError(commandName, "Add at least one modifier (Ctrl, Alt, or Cmd).");
    return; // stay recording so the user can try again
  }
  const duplicateCommand = findDuplicateCommand(commandShortcut, commandName);
  if (duplicateCommand) {
    showRowError(commandName, `Already used by "${commandDisplayLabel(duplicateCommand)}". Choose a different shortcut.`);
    return; // stay recording so the user can try again
  }
  stopRecording();
  clearRowError(commandName);
  if (commandName === "search-tabs") {
    applySearchTabsShortcut(combo);
  } else {
    applyCommandShortcut(commandName, commandShortcut);
  }
}

// One logical preference lives in two stores (storage.local for the in-page
// trigger, browser.commands for chrome/new-tab pages). The background writes
// both in one queue, so command events from these writes cannot race a later
// Clear or be mistaken for about:addons remaps.
async function saveTabSearchShortcut(shortcut) {
  let response;
  try {
    response = await browser.runtime.sendMessage({ type: "tabsearch-shortcut-set", shortcut });
  } catch (error) {
    console.error("Tab search shortcut save failed:", error);
    response = { ok: false, error: "storage" };
  }
  await refreshCommandShortcuts();
  return response || { ok: false, error: "storage" };
}

async function applySearchTabsShortcut(combo) {
  const response = await saveTabSearchShortcut(combo);
  if (response.ok) {
    state.tabSearchShortcut = combo;
    renderShortcut();
    setShortcutStatus("Saved", "ok");
  } else if (response.error === "duplicate") {
    showRowError("search-tabs", `Already used by "${commandDisplayLabel(response.command)}". Choose a different shortcut.`);
  } else if (response.error === "command") {
    showRowError("search-tabs", commandUpdateErrorText(response));
  } else {
    setShortcutStatus("Save failed. See extension console.", "error");
  }
}

function applyCommandShortcut(commandName, commandShortcut) {
  if (!hasCommandsApi()) {
    state.commandShortcuts[commandName] = commandShortcut;
    renderCommandRow(commandName);
    return;
  }
  updateCommandShortcut(commandName, commandShortcut).catch((error) => {
    console.error(`${commandName} command update failed:`, error);
    showRowError(commandName, commandUpdateErrorText(error));
  });
}

async function updateCommandShortcut(commandName, commandShortcut) {
  await browser.commands.update({ name: commandName, shortcut: commandShortcut });
  state.commandShortcuts[commandName] = commandShortcut;
  renderRecorderButton(commandName);
}

function clearShortcutRow(commandName) {
  if (recordingCommand === commandName) stopRecording();
  clearRowError(commandName);
  if (commandName === "search-tabs") {
    (async () => {
      const response = await saveTabSearchShortcut(null);
      if (!response.ok) {
        setShortcutStatus("Save failed. See extension console.", "error");
        return;
      }
      state.tabSearchShortcut = null;
      renderShortcut();
      if (response.commandError === "duplicate") {
        setShortcutStatus(`In-page shortcut disabled. The browser shortcut was not reset because "${commandDisplayLabel(response.command)}" uses its default key.`, "error");
      } else if (response.commandError) {
        // Storage is clear but Firefox still holds the old command binding: say so
        // instead of rendering a clean "disabled" state that is only half true.
        setShortcutStatus("In-page shortcut disabled, but the browser shortcut could not be reset — clear it in about:addons.", "error");
      } else {
        setShortcutStatus("Tab search shortcut disabled", "ok");
      }
    })();
    return;
  }
  if (hasCommandsApi()) {
    browser.commands.reset(commandName)
      .then(() => {
        state.commandShortcuts[commandName] = "";
        renderRecorderButton(commandName);
      })
      .catch((error) => {
        console.error(`${commandName} command reset failed:`, error);
        showRowError(commandName, commandUpdateErrorText(error));
      });
    return;
  }
  state.commandShortcuts[commandName] = "";
  renderCommandRow(commandName);
}

async function refreshCommandShortcuts() {
  if (typeof browser === "undefined" || !browser.commands || typeof browser.commands.getAll !== "function") return;
  try {
    const all = await browser.commands.getAll();
    const map = {};
    for (const command of Array.isArray(all) ? all : []) {
      if (command && typeof command.name === "string") {
        map[command.name] = typeof command.shortcut === "string" ? command.shortcut : "";
      }
    }
    state.commandShortcuts = map;
    renderShortcuts();
  } catch (error) {
    console.error("commands.getAll failed:", error);
  }
}

function setupAnchorNav() {
  const nav = document.querySelector(".anchor-nav");
  if (!nav || typeof IntersectionObserver !== "function") return;
  const links = new Map();
  for (const link of nav.querySelectorAll("a[href^='#']")) {
    links.set(link.getAttribute("href").slice(1), link);
  }
  const sections = [...links.keys()].map((id) => document.getElementById(id)).filter(Boolean);
  if (sections.length === 0) return;
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const link = links.get(entry.target.id);
      if (!link) continue;
      for (const other of links.values()) other.classList.remove("active");
      link.classList.add("active");
    }
  }, { rootMargin: "-72px 0px -55% 0px", threshold: 0 });
  for (const section of sections) observer.observe(section);
}


function applyStorageChange(changes) {
  // Record the changed keys for every in-flight load so none of them overwrite
  // this fresher value with its older snapshot when it commits.
  for (const changeSet of activeLoadChangeSets) {
    for (const key of Object.keys(changes)) {
      changeSet.add(key);
    }
  }
  if (changes.lenses) {
    state.lenses = normalizeLenses(changes.lenses.newValue);
    syncUntouchedDefaultLenses();
  }
  if (changes.lensTabSnapshots) {
    snapshotSummaries.clear();
    const snapshots = changes.lensTabSnapshots.newValue;
    if (isRecord(snapshots)) {
      for (const [lensId, snapshot] of Object.entries(snapshots)) {
        if (isRecord(snapshot) && Number.isFinite(snapshot.at) && Array.isArray(snapshot.tabs)) {
          snapshotSummaries.set(lensId, { at: snapshot.at, tabCount: snapshot.tabs.length });
        }
      }
    }
  }
  if (changes.activeView) {
    state.activeView = isRecord(changes.activeView.newValue) ? changes.activeView.newValue : { kind: "all" };
    state.historyActiveView = state.activeView;
  }
  if (changes.lastActivation) {
    state.lastActivation = isRecord(changes.lastActivation.newValue) ? changes.lastActivation.newValue : null;
  }
  if (changes.legacyFocusMappingsBackup) {
    state.legacyFocusMappingsBackup = isRecord(changes.legacyFocusMappingsBackup.newValue) ? changes.legacyFocusMappingsBackup.newValue : null;
  }
  if (changes.seenFocusIds) {
    state.seenFocusIds = normalizeSeen(changes.seenFocusIds.newValue);
  }
  if (changes.lastFocusSeen) {
    state.lastFocusSeen = typeof changes.lastFocusSeen.newValue === "string" ? changes.lastFocusSeen.newValue : null;
  }
  if (changes.lastAction) {
    state.lastAction = typeof changes.lastAction.newValue === "string" ? changes.lastAction.newValue : null;
  }
  if (changes.groupTitles) {
    state.groupTitles = normalizeStringArray(changes.groupTitles.newValue);
  }
  if (changes.unmappedFocusId) {
    state.unmappedFocusId = typeof changes.unmappedFocusId.newValue === "string" ? changes.unmappedFocusId.newValue : null;
  }
  if (changes.missingGroup) {
    state.missingGroup = typeof changes.missingGroup.newValue === "string" ? changes.missingGroup.newValue : null;
  }
  if (changes.emptyGroup) {
    state.emptyGroup = typeof changes.emptyGroup.newValue === "string" ? changes.emptyGroup.newValue : null;
  }
  if (changes.expandedGroups) {
    state.expandedGroups = normalizeStringArray(changes.expandedGroups.newValue);
  }
  if (changes.collapsedGroups) {
    state.collapsedGroups = normalizeStringArray(changes.collapsedGroups.newValue);
  }
  if (changes.updateFailures) {
    state.updateFailures = normalizeStringArray(changes.updateFailures.newValue);
  }
  if (changes.connectionState) {
    state.connectionState = normalizeConnectionState(changes.connectionState.newValue);
  }
  if (changes.busToken) {
    state.busToken = normalizeBusToken(changes.busToken.newValue);
  }
  if (changes.busPairingStatus) {
    state.busPairingStatus = normalizeBusPairingStatus(changes.busPairingStatus.newValue);
  }
  if (changes.lastError) {
    state.lastError = normalizeLastError(changes.lastError.newValue);
  }
  if (changes.tabSearchShortcut) {
    state.tabSearchShortcut = normalizeShortcut(changes.tabSearchShortcut.newValue);
    renderShortcut();
  }
  if (changes.aiProvider) {
    state.aiProvider = normalizeProvider(changes.aiProvider.newValue);
  }
  if (changes.aiGroupingPrompt) {
    state.aiGroupingPrompt = normalizeGroupingPrompt(changes.aiGroupingPrompt.newValue);
    renderGroupingPrompt();
  }
  if (changes.discardCollapsedTabs) {
    state.discardCollapsedTabs = changes.discardCollapsedTabs.newValue === true;
    renderPerformanceSettings();
  }
  if (changes.syncLenses) {
    state.syncLenses = changes.syncLenses.newValue === true;
    renderSyncSettings();
  }
  if (changes.syncLastError) {
    state.syncLastError = typeof changes.syncLastError.newValue === "string" ? changes.syncLastError.newValue : "";
    renderSyncSettings();
  }
  if (changes.lastProviderCheck) {
    state.lastProviderCheck = normalizeProviderCheck(changes.lastProviderCheck.newValue);
    renderProviderLastCheck();
  }
  if (changes.focusCatalog) {
    state.focusCatalog = isRecord(changes.focusCatalog.newValue) ? changes.focusCatalog.newValue : {};
  }
  if (changes.lensSchedules) {
    state.lensSchedules = normalizeLensSchedules(changes.lensSchedules.newValue);
  }
  if (changes.focusSessionHistory) {
    state.focusSessionHistory = normalizeFocusSessionHistory(changes.focusSessionHistory.newValue);
  }
  if (changes.automationFallback) {
    state.automationFallback = isRecord(changes.automationFallback.newValue) ? changes.automationFallback.newValue : { kind: "all" };
  }
  render();
}

let firefoxGroupsRefreshGen = 0;
async function refreshFirefoxGroups() {
  // Focus-triggered refreshes can overlap; stamp each and apply only the latest
  // snapshot so an older query resolving last cannot repaint stale group state.
  const myGen = ++firefoxGroupsRefreshGen;
  const snapshot = await queryFirefoxGroupSnapshot();
  if (myGen !== firefoxGroupsRefreshGen) {
    return;
  }
  state.firefoxGroupTitles = snapshot.titles;
  state.firefoxGroupTitleCounts = snapshot.counts;
  state.currentGroups = snapshot.currentGroups;
  render();
}

async function refreshContainers() {
  const containers = await requestContainers();
  state.containers = containers;
  state.containerNames = uniqueSortedTitlesFromValues(containers.map((container) => container.name));
  render();
}


const AI_GROUPING_PROMPT_MAX = 4000;

function normalizeGroupingPrompt(value) {
  if (typeof value !== "string") {
    return "";
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return "";
  }
  return trimmed.length > AI_GROUPING_PROMPT_MAX
    ? trimmed.slice(0, AI_GROUPING_PROMPT_MAX)
    : trimmed;
}

const PROVIDER_PRESETS = {
  openai: { baseURL: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  groq: { baseURL: "https://api.groq.com/openai/v1", model: "llama-3.3-70b-versatile" },
  openrouter: { baseURL: "https://openrouter.ai/api/v1", model: "openai/gpt-4o-mini" },
};

function normalizeProvider(value) {
  if (
    isRecord(value) &&
    value.kind === "custom" &&
    typeof value.baseURL === "string" &&
    typeof value.model === "string"
  ) {
    return {
      kind: "custom",
      baseURL: value.baseURL,
      model: value.model,
      apiKey: typeof value.apiKey === "string" ? value.apiKey : "",
    };
  }
  return { kind: "foundation" };
}

function normalizeProviderCheck(value) {
  if (
    isRecord(value) &&
    typeof value.at === "number" &&
    Number.isFinite(value.at) &&
    typeof value.detail === "string"
  ) {
    return {
      at: value.at,
      ok: value.ok === true,
      detail: value.detail,
    };
  }
  return null;
}

// Firefox host match patterns have no syntax for IPv6 literal hosts, so an
// extension can never be granted access to http://[::1]:port — accepting it here
// would only produce fetches that fail later. Reject it with the workaround
// instead of the misleading "use https" error.
const IPV6_LOOPBACK_HOSTS = ["::1", "[::1]"];

function validateProviderBaseURL(baseURL) {
  let parsed;
  try {
    parsed = new URL(baseURL);
  } catch (error) {
    return { error: "That base URL is not valid." };
  }
  if (parsed.username || parsed.password) {
    return { error: "Remove the username/password from the base URL." };
  }
  // /models and /chat/completions are appended to this URL, so a query string or
  // fragment would silently move the suffix out of the path and every request
  // would hit the wrong endpoint.
  if (parsed.search || parsed.hash) {
    return { error: "Remove the query string or #fragment from the base URL." };
  }
  if (IPV6_LOOPBACK_HOSTS.includes(parsed.hostname)) {
    return { error: "Firefox extensions cannot be granted IPv6 hosts. Use http://127.0.0.1:port or http://localhost:port." };
  }
  const loopbackHosts = ["localhost", "127.0.0.1"];
  if (parsed.protocol !== "https:" && !loopbackHosts.includes(parsed.hostname)) {
    return { error: "Use an https:// URL. Plain http is only allowed for localhost." };
  }
  return { parsed, origin: parsed.origin };
}

function requestProviderOriginPermission(parsed) {
  // WebExtension host match patterns forbid a port, so request protocol+hostname only
  // (e.g. http://localhost/* for http://localhost:11434/v1).
  return browser.permissions.request({ origins: [`${parsed.protocol}//${parsed.hostname}/*`] });
}

function providerEndpoint(baseURL, path) {
  return `${baseURL.replace(/\/+$/, "")}${path}`;
}

function providerHeaders(apiKey, body = false) {
  const headers = { Accept: "application/json" };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  if (body) {
    headers["Content-Type"] = "application/json";
  }
  return headers;
}

function setProviderTestStatus(message) {
  const status = document.getElementById("provider-test-status");
  if (status) {
    status.textContent = message;
  }
}

function formatProviderCheckTime(at) {
  const elapsed = Date.now() - at;
  if (elapsed >= 0 && elapsed < 60000) {
    return "just now";
  }
  if (elapsed >= 0 && elapsed < 3600000) {
    const minutes = Math.max(1, Math.round(elapsed / 60000));
    return `${minutes} min ago`;
  }
  if (elapsed >= 0 && elapsed < 86400000) {
    const hours = Math.max(1, Math.round(elapsed / 3600000));
    return `${hours} hr ago`;
  }
  return new Date(at).toLocaleString();
}

function renderProviderLastCheck() {
  const status = document.getElementById("provider-test-status");
  if (!status || status.textContent) {
    return;
  }
  if (!state.lastProviderCheck) {
    status.textContent = "";
    return;
  }
  status.textContent = `Last check: ${formatProviderCheckTime(state.lastProviderCheck.at)} \u2014 ${state.lastProviderCheck.detail}`;
}

async function rememberProviderCheck(ok, detail) {
  const check = { at: Date.now(), ok, detail };
  state.lastProviderCheck = check;
  setProviderTestStatus(detail);
  try {
    await browser.storage.local.set({ lastProviderCheck: check });
  } catch (error) {
    // The visible result is still useful if private browsing or quota blocks diagnostics.
  }
}

function providerNetworkFailure(error) {
  if (error && error.name === "AbortError") {
    return "Connection failed: Request timed out.";
  }
  return `Connection failed: ${error && error.message ? error.message : "Network error"}`;
}

async function fetchProvider(url, options) {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 10000);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    window.clearTimeout(timeout);
  }
}

function openAIModelIds(payload) {
  if (!isRecord(payload) || !Array.isArray(payload.data)) {
    return null;
  }
  const ids = [];
  for (const item of payload.data) {
    if (isRecord(item) && typeof item.id === "string" && item.id) {
      ids.push(item.id);
      if (ids.length >= 100) {
        break;
      }
    }
  }
  if (payload.data.length > 0 && ids.length === 0) {
    return null;
  }
  return ids;
}

function fillProviderModels(ids) {
  const datalist = document.getElementById("provider-models");
  if (!datalist) {
    return;
  }
  const options = ids.map((id) => {
    const option = document.createElement("option");
    option.value = id;
    return option;
  });
  datalist.replaceChildren(...options);
}

async function testProviderConnection() {
  const button = document.getElementById("provider-test");
  if (button) {
    button.disabled = true;
  }
  setProviderTestStatus("Testing connection\u2026");
  try {
    const baseURL = document.getElementById("provider-url").value.trim();
    const model = document.getElementById("provider-model").value.trim();
    const apiKey = document.getElementById("provider-key").value.trim();
    if (!baseURL) {
      await rememberProviderCheck(false, "Enter an API base URL.");
      return;
    }

    const validation = validateProviderBaseURL(baseURL);
    if (validation.error) {
      await rememberProviderCheck(false, validation.error);
      return;
    }

    let granted;
    try {
      granted = await requestProviderOriginPermission(validation.parsed);
    } catch (error) {
      await rememberProviderCheck(false, "Could not request permission for that domain.");
      return;
    }
    if (!granted) {
      await rememberProviderCheck(false, "Permission denied \u2014 the extension can't reach that domain.");
      return;
    }

    const modelsURL = providerEndpoint(baseURL, "/models");
    let response = null;
    try {
      response = await fetchProvider(modelsURL, {
        method: "GET",
        headers: providerHeaders(apiKey),
      });
    } catch (error) {
      response = null;
    }

    if (response && response.ok) {
      try {
        const ids = openAIModelIds(await response.json());
        if (ids) {
          fillProviderModels(ids);
          await rememberProviderCheck(true, `Found ${ids.length} models.`);
          return;
        }
      } catch (error) {
        // Non-JSON responses commonly mean the provider uses a different models path.
      }
    }

    if (!model) {
      await rememberProviderCheck(false, "Set a model to run the fallback check.");
      return;
    }

    try {
      const fallback = await fetchProvider(providerEndpoint(baseURL, "/chat/completions"), {
        method: "POST",
        headers: providerHeaders(apiKey, true),
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: "ping" }],
          max_tokens: 1,
        }),
      });
      if (fallback.ok) {
        await rememberProviderCheck(true, `Model list unavailable, but the endpoint responded (HTTP ${fallback.status}).`);
      } else {
        await rememberProviderCheck(false, `Connection failed: HTTP ${fallback.status}`);
      }
    } catch (error) {
      await rememberProviderCheck(false, providerNetworkFailure(error));
    }
  } finally {
    if (button) {
      button.disabled = false;
    }
  }
}

let toastTimer = null;
function showToast(message, kind = "") {
  if (!message) {
    return;
  }
  const host = document.getElementById("toast-host");
  if (!host) {
    return;
  }
  const toast = document.createElement("div");
  toast.className = `toast ${kind}`.trim();
  toast.textContent = message;
  host.replaceChildren(toast);
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => toast.classList.add("show"));
  } else {
    toast.classList.add("show");
  }
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toast.classList.remove("show");
    toast.addEventListener("transitionend", () => toast.remove(), { once: true });
  }, kind === "error" ? 5000 : 3000);
}

function providerCustomVisible(visible) {
  const custom = document.getElementById("provider-custom");
  if (custom) {
    custom.hidden = !visible;
  }
  const test = document.getElementById("provider-test");
  if (test) {
    test.hidden = !visible;
  }
}

function renderProvider() {
  const provider = state.aiProvider || { kind: "foundation" };
  const kind = provider.kind === "custom" ? "custom" : "foundation";
  for (const radio of document.querySelectorAll('input[name="provider-kind"]')) {
    radio.checked = radio.value === kind;
  }
  providerCustomVisible(kind === "custom");
  if (kind === "custom") {
    document.getElementById("provider-url").value = provider.baseURL || "";
    document.getElementById("provider-model").value = provider.model || "";
    document.getElementById("provider-key").value = provider.apiKey || "";
  }
  renderProviderLastCheck();
}

function applyProviderPreset(presetKey) {
  const preset = PROVIDER_PRESETS[presetKey];
  if (!preset) {
    return;
  }
  for (const radio of document.querySelectorAll('input[name="provider-kind"]')) {
    radio.checked = radio.value === "custom";
  }
  providerCustomVisible(true);
  document.getElementById("provider-url").value = preset.baseURL;
  document.getElementById("provider-model").value = preset.model;
  document.getElementById("provider-key").focus();
}

let promptDetailsInitialized = false;

function renderGroupingPrompt() {
  const field = document.getElementById("ai-grouping-prompt");
  if (field) {
    field.value = state.aiGroupingPrompt || DEFAULT_GROUPING_PROMPT;
  }
  // Surface an existing customization once at load; after that the
  // open/closed state belongs to the user (render runs often).
  if (!promptDetailsInitialized) {
    promptDetailsInitialized = true;
    const details = document.getElementById("ai-prompt-details");
    if (details && state.aiGroupingPrompt) {
      details.open = true;
    }
  }
}

async function resetGroupingPrompt() {
  await browser.storage.local.set({ aiGroupingPrompt: "" });
  state.aiGroupingPrompt = "";
  const field = document.getElementById("ai-grouping-prompt");
  if (field) {
    field.value = DEFAULT_GROUPING_PROMPT;
  }
  showToast("Reset to the default grouping prompt.", "ok");
}

async function saveProvider() {
  const checked = document.querySelector('input[name="provider-kind"]:checked');
  const kind = checked ? checked.value : "foundation";
  const promptField = document.getElementById("ai-grouping-prompt");
  let promptOverride = normalizeGroupingPrompt(promptField ? promptField.value : "");
  if (promptOverride === DEFAULT_GROUPING_PROMPT) {
    promptOverride = "";
  }

  if (kind !== "custom") {
    const provider = { kind: "foundation" };
    await browser.storage.local.set({ aiProvider: provider, aiGroupingPrompt: promptOverride });
    state.aiProvider = provider;
    state.aiGroupingPrompt = promptOverride;
    if (promptField) {
      promptField.value = promptOverride || DEFAULT_GROUPING_PROMPT;
    }
    showToast("Saved — using the on-device Foundation model.", "ok");
    return;
  }

  const baseURL = document.getElementById("provider-url").value.trim();
  const model = document.getElementById("provider-model").value.trim();
  const apiKey = document.getElementById("provider-key").value.trim();
  if (!baseURL || !model) {
    showToast("Enter both an API base URL and a model.", "error");
    return;
  }
  const validation = validateProviderBaseURL(baseURL);
  if (validation.error) {
    showToast(validation.error, "error");
    return;
  }
  const origin = validation.origin;

  let granted;
  try {
    granted = await requestProviderOriginPermission(validation.parsed);
  } catch (error) {
    console.error("Host permission request failed:", error);
    showToast("Could not request permission for that domain.", "error");
    return;
  }
  if (!granted) {
    showToast("Permission denied — the extension can't reach that domain.", "error");
    return;
  }

  const provider = { kind: "custom", baseURL, model, apiKey };
  await browser.storage.local.set({ aiProvider: provider, aiGroupingPrompt: promptOverride });
  state.aiProvider = provider;
  state.aiGroupingPrompt = promptOverride;
  if (promptField) {
    promptField.value = promptOverride || DEFAULT_GROUPING_PROMPT;
  }
  showToast(`Saved — using ${model} at ${origin}.`, "ok");
}

document.addEventListener("DOMContentLoaded", () => {
  document.getElementById("save-window-lens").addEventListener("click", () => {
    saveWindowAsLens().catch((error) => {
      console.error("Save current window lens failed:", error);
      setStatus("Save failed. See extension console for details.", "error");
    });
  });
  document.getElementById("new-empty-lens").addEventListener("click", () => {
    createEmptyLens().catch((error) => {
      console.error("Create empty lens failed:", error);
      setStatus("Create failed. See extension console for details.", "error");
    });
  });
  document.getElementById("lens-import-add").addEventListener("click", () => {
    addLensFromCode().catch((error) => {
      console.error("Lens code import failed:", error);
      showToast("Not a valid lens code.", "error");
    });
  });
  const importToggle = document.getElementById("import-lens-toggle");
  if (importToggle) {
    importToggle.addEventListener("click", toggleLensImport);
  }
  const importCancel = document.getElementById("lens-import-cancel");
  if (importCancel) {
    importCancel.addEventListener("click", closeLensImport);
  }
  document.getElementById("export-lens-pack").addEventListener("click", exportLensPack);
  document.getElementById("lens-template-add").addEventListener("click", importStarterLens);


  const syncLenses = document.getElementById("sync-lenses");
  if (syncLenses) {
    syncLenses.addEventListener("change", () => {
      persistSyncLenses(syncLenses.checked).catch((error) => {
        console.error("Lens sync setting save failed:", error);
        renderSyncSettings();
      });
    });
  }

  const shortcutList = document.querySelector(".shortcut-list");
  if (shortcutList) {
    shortcutList.addEventListener("click", onShortcutListClick);
    shortcutList.addEventListener("keydown", onShortcutListKeydown);
  }

  if (
    typeof browser !== "undefined" &&
    browser.commands &&
    browser.commands.onChanged &&
    typeof browser.commands.onChanged.addListener === "function"
  ) {
    browser.commands.onChanged.addListener((changeInfo) => {
      if (changeInfo && typeof changeInfo.name === "string") {
        state.commandShortcuts[changeInfo.name] =
          typeof changeInfo.newShortcut === "string" ? changeInfo.newShortcut : "";
        renderShortcuts();
      }
    });
  }

  const discardCollapsedTabs = document.getElementById("discard-collapsed-tabs");
  if (discardCollapsedTabs) {
    discardCollapsedTabs.addEventListener("change", () => {
      persistDiscardCollapsedTabs(discardCollapsedTabs.checked).catch((error) => {
        console.error("Discard collapsed tabs setting save failed:", error);
        renderPerformanceSettings();
        showToast("Save failed. See extension console.", "error");
      });
    });
  }

  document.getElementById("preset-openai").addEventListener("click", () => applyProviderPreset("openai"));
  document.getElementById("preset-groq").addEventListener("click", () => applyProviderPreset("groq"));
  document.getElementById("preset-openrouter").addEventListener("click", () => applyProviderPreset("openrouter"));
  for (const radio of document.querySelectorAll('input[name="provider-kind"]')) {
    radio.addEventListener("change", () => {
      const selected = document.querySelector('input[name="provider-kind"]:checked');
      providerCustomVisible(!!selected && selected.value === "custom");
    });
  }

  document.getElementById("provider-save").addEventListener("click", () => {
    saveProvider().catch((error) => {
      console.error("Provider save failed:", error);
      showToast("Save failed. See extension console.", "error");
    });
  });

  document.getElementById("provider-test").addEventListener("click", () => {
    testProviderConnection();
  });

  document.getElementById("ai-prompt-reset").addEventListener("click", () => {
    resetGroupingPrompt().catch((error) => {
      console.error("Grouping prompt reset failed:", error);
      showToast("Reset failed. See extension console.", "error");
    });
  });

  document.getElementById("bus-token-save").addEventListener("click", () => {
    saveBusToken().catch((error) => {
      console.error("Pairing token save failed:", error);
      showToast("Save failed. See extension console.", "error");
    });
  });

  document.getElementById("provider-key-toggle").addEventListener("click", () => {
    const input = document.getElementById("provider-key");
    const toggle = document.getElementById("provider-key-toggle");
    const reveal = input.type === "password";
    input.type = reveal ? "text" : "password";
    toggle.textContent = reveal ? "Hide" : "Show";
  });

  document.getElementById("settings-export").addEventListener("click", () => {
    try {
      exportSettings();
    } catch (error) {
      console.error("Settings export failed:", error);
      showToast("Export failed. See extension console.", "error");
    }
  });
  document.getElementById("settings-import").addEventListener("change", (event) => {
    const file = event.target.files && event.target.files[0];
    importSettingsFile(file).catch((error) => {
      console.error("Settings import failed:", error);
      showToast("Import failed. Check the JSON file.", "error");
    }).finally(() => {
      event.target.value = "";
    });
  });

  browser.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "local") {
      applyStorageChange(changes);
    }
  });

  // The background mirrors imported/synced shortcuts into commands after the
  // storage change lands; re-read so the binding warning reflects them.
  if (browser.commands && browser.commands.onChanged) {
    browser.commands.onChanged.addListener(() => {
      refreshCommandShortcuts();
    });
  }

  window.addEventListener("focus", () => {
    refreshFirefoxGroups().catch((error) => {
      console.error("Firefox tab group refresh failed:", error);
    });
    refreshContainers().catch((error) => {
      console.error("Firefox container refresh failed:", error);
    });
  });

  setupAnchorNav();

  loadAll().catch((error) => {
    console.error("Tabloupe options load failed:", error);
    setStatus("Load failed. See extension console for details.", "error");
  });
});
