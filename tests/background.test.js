const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const crypto = require("node:crypto");

const backgroundSource = fs.readFileSync(path.join(__dirname, "..", "background.js"), "utf8");

const LEGACY_KEY = "focus" + "Mappings";

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function nextTick() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function settle() {
  await nextTick();
  await nextTick();
  await nextTick();
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject, started: false };
}

async function waitFor(assertion) {
  let lastError;
  // Some awaited assertions depend on genuinely wall-clock-async work
  // (WebCrypto HMAC in the bus auth path runs on libuv's threadpool), so
  // pump both microtasks (settle) and a real timer between polls. A
  // setImmediate-only loop can drain in microseconds before the threadpool
  // op resolves, which made the bus/calendar tests flaky under CI load.
  for (let i = 0; i < 100; i += 1) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await settle();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  throw lastError;
}

function createHarness({
  storage = {},
  groups = [],
  tabs = [],
  currentWindowId = 1,
  deferFirstGroupUpdate = false,
  failTabMessage = false,
  failTabRemoveAttempts = 0,
  fetchHandler = null,
  history = [],
  failSearch = false,
  noHistoryApi = false,
  noSearchApi = false,
  groupFailTabIds = [],
  sessionData: sessionDataInput = null,
  storageSync = null,
  containers = null,
  extraCommands = [],
} = {}) {
  const storageData = clone(storage) || {};
  const syncData = storageSync === null ? null : clone(storageSync) || {};
  const sessionData = sessionDataInput || {};
  const groupState = clone(groups);
  const tabState = clone(tabs);
  const notifications = [];
  const clearedNotifications = [];
  const tabUpdates = [];
  const openedOptions = [];
  const storageListeners = [];
  const installedListeners = [];
  const startupListeners = [];
  const clickedListeners = [];
  const buttonClickedListeners = [];
  const messageListeners = [];
  const sockets = [];
  const alarms = [];
  const clearedAlarms = [];
  const sentMessages = [];
  const groupCreations = [];
  const windowUpdates = [];
  const removedTabs = [];
  const discardedTabs = [];
  const tabCreations = [];
  const tabMessages = [];
  const commandListeners = [];
  const commandChangedListeners = [];
  const commandUpdates = [];
  const commandResets = [];
  let searchTabsShortcut = "Ctrl+S";
  const tabCreatedListeners = [];
  const tabUpdatedListeners = [];
  const windowRemovedListeners = [];
  const syncSets = [];
  const syncRemoves = [];
  const identityQueries = [];
  const identityListeners = [];
  const fetchCalls = [];
  const historySearches = [];
  const searchQueries = [];
  let historyResults = history;
  let nextTabId = Math.max(1000, ...tabState.map((tab) => (typeof tab.id === "number" ? tab.id : 0))) + 1;
  let remainingTabRemoveFailures = failTabRemoveAttempts;
  const timers = new Map();
  const consoleErrors = [];
  const consoleWarnings = [];
  const browserActionState = {
    badgeText: "",
    badgeBackgroundColor: null,
    title: "",
  };
  const browserActionCalls = [];
  const testConsole = {
    ...console,
    error(...args) {
      consoleErrors.push(args);
    },
    warn(...args) {
      consoleWarnings.push(args);
    },
  };
  const firstGroupUpdate = deferFirstGroupUpdate ? deferred() : null;
  let nextTimerId = 1;
  let nextWindowId = 100;

  const browser = {
    browserAction: {
      async setBadgeText({ text }) {
        browserActionState.badgeText = text;
        browserActionCalls.push({ method: "setBadgeText", text });
      },
      async setBadgeBackgroundColor({ color }) {
        browserActionState.badgeBackgroundColor = color;
        browserActionCalls.push({ method: "setBadgeBackgroundColor", color });
      },
      async setTitle({ title }) {
        browserActionState.title = title;
        browserActionCalls.push({ method: "setTitle", title });
      },
    },
    alarms: {
      create(name, config) {
        alarms.push({ name, config: clone(config) });
      },
      clear(name) {
        clearedAlarms.push(name);
      },
      onAlarm: {
        addListener(listener) {
          alarms.listener = listener;
        }
      }
    },
    windows: {
      WINDOW_ID_CURRENT: -2,
      async getCurrent() {
        return { id: currentWindowId };
      },
      async update(id, patch) {
        windowUpdates.push({ id, patch: clone(patch) });
        return { id };
      },
      async create({ tabId } = {}) {
        const id = nextWindowId;
        nextWindowId += 1;
        if (typeof tabId === "number") {
          const tab = tabState.find((candidate) => candidate.id === tabId);
          if (tab) {
            tab.windowId = id;
          }
        }
        return { id };
      },
      onRemoved: { addListener: (listener) => windowRemovedListeners.push(listener) },
    },
    storage: {
      local: {
        async get(keys) {
          if (keys === null || keys === undefined) {
            return clone(storageData) || {};
          }
          if (typeof keys === "string") {
            return { [keys]: clone(storageData[keys]) };
          }
          if (Array.isArray(keys)) {
            const output = {};
            for (const key of keys) {
              output[key] = clone(storageData[key]);
            }
            return output;
          }
          const output = { ...keys };
          for (const key of Object.keys(keys)) {
            if (Object.prototype.hasOwnProperty.call(storageData, key)) {
              output[key] = clone(storageData[key]);
            }
          }
          return output;
        },
        async set(values) {
          const changes = {};
          for (const [key, value] of Object.entries(values)) {
            changes[key] = {
              oldValue: clone(storageData[key]),
              newValue: clone(value),
            };
            storageData[key] = clone(value);
          }
          for (const listener of storageListeners) {
            Promise.resolve().then(() => listener(changes, "local"));
          }
        },
      },
      ...(syncData ? {
        sync: {
          async get(keys) {
            if (keys === null || keys === undefined) {
              return clone(syncData) || {};
            }
            if (typeof keys === "string") {
              return { [keys]: clone(syncData[keys]) };
            }
            if (Array.isArray(keys)) {
              const output = {};
              for (const key of keys) {
                output[key] = clone(syncData[key]);
              }
              return output;
            }
            const output = { ...keys };
            for (const key of Object.keys(keys)) {
              if (Object.prototype.hasOwnProperty.call(syncData, key)) {
                output[key] = clone(syncData[key]);
              }
            }
            return output;
          },
          async set(values) {
            const changes = {};
            syncSets.push(clone(values));
            for (const [key, value] of Object.entries(values)) {
              changes[key] = {
                oldValue: clone(syncData[key]),
                newValue: clone(value),
              };
              syncData[key] = clone(value);
            }
            for (const listener of storageListeners) {
              Promise.resolve().then(() => listener(changes, "sync"));
            }
          },
          async remove(keys) {
            const list = Array.isArray(keys) ? keys : [keys];
            const changes = {};
            syncRemoves.push(clone(list));
            for (const key of list) {
              if (typeof key !== "string") continue;
              changes[key] = {
                oldValue: clone(syncData[key]),
                newValue: undefined,
              };
              delete syncData[key];
            }
            if (Object.keys(changes).length > 0) {
              for (const listener of storageListeners) {
                Promise.resolve().then(() => listener(changes, "sync"));
              }
            }
          },
        },
      } : {}),
      session: {
        async get(keys) {
          if (keys === null || keys === undefined) {
            return clone(sessionData) || {};
          }
          if (typeof keys === "string") {
            return { [keys]: clone(sessionData[keys]) };
          }
          if (Array.isArray(keys)) {
            const output = {};
            for (const key of keys) {
              output[key] = clone(sessionData[key]);
            }
            return output;
          }
          const output = { ...keys };
          for (const key of Object.keys(keys)) {
            if (Object.prototype.hasOwnProperty.call(sessionData, key)) {
              output[key] = clone(sessionData[key]);
            }
          }
          return output;
        },
        async set(values) {
          for (const [key, value] of Object.entries(values)) {
            sessionData[key] = clone(value);
          }
        },
      },
      onChanged: {
        addListener(listener) {
          storageListeners.push(listener);
        },
      },
    },
    runtime: {
      onInstalled: { addListener: (listener) => installedListeners.push(listener) },
      onStartup: { addListener: (listener) => startupListeners.push(listener) },
      onMessage: { addListener: (listener) => messageListeners.push(listener) },
      getURL: (path = "") => `moz-extension://tab-lens/${path}`,
      openOptionsPage: () => openedOptions.push(true),
    },
    notifications: {
      async create(...args) {
        const options = args.length === 2 ? args[1] : args[0];
        assert.ok(!Object.prototype.hasOwnProperty.call(options, "buttons"), "Firefox notifications must not include buttons");
        notifications.push(args);
        return args.length === 2 ? args[0] : "generated-notification-id";
      },
      async clear(notificationId) {
        clearedNotifications.push(notificationId);
      },
      onClicked: { addListener: (listener) => clickedListeners.push(listener) },
      onButtonClicked: { addListener: (listener) => buttonClickedListeners.push(listener) },
    },
    tabGroups: {
      async query(query = {}) {
        return clone(groupState.filter((group) => {
          if (query.windowId !== undefined && group.windowId !== query.windowId) return false;
          return true;
        }));
      },
      async update(id, patch) {
        const group = groupState.find((candidate) => candidate.id === id);
        assert.ok(group, `group ${id} exists`);
        if (firstGroupUpdate && !firstGroupUpdate.started) {
          firstGroupUpdate.started = true;
          await firstGroupUpdate.promise;
        }
        if (patch.collapsed === true && tabState.some((tab) => tab.groupId === id && tab.active)) {
          throw new Error(`cannot collapse active group ${id}`);
        }
        if (group.failUpdate) {
          throw new Error(`group ${id} update failed`);
        }
        Object.assign(group, patch);
        return clone(group);
      },
    },
    tabs: {
      async query(query) {
        return clone(tabState.filter((tab) => {
          if (query.groupId !== undefined && tab.groupId !== query.groupId) return false;
          const tabWindowId = typeof tab.windowId === "number" ? tab.windowId : currentWindowId;
          if (query.active !== undefined && Boolean(tab.active) !== query.active) return false;
          if (query.currentWindow === true && tabWindowId !== currentWindowId) return false;
          if (query.windowId === browser.windows.WINDOW_ID_CURRENT) {
            return tabWindowId === currentWindowId;
          }
          if (query.windowId !== undefined && tabWindowId !== query.windowId) return false;
          return true;
        }));
      },
      async create(props) {
        const created = { id: nextTabId, windowId: currentWindowId, active: false, ...clone(props) };
        nextTabId += 1;
        if (created.active) {
          const targetWindowId = typeof created.windowId === "number" ? created.windowId : currentWindowId;
          for (const candidate of tabState) {
            const candidateWindowId = typeof candidate.windowId === "number" ? candidate.windowId : currentWindowId;
            if (candidateWindowId === targetWindowId) {
              candidate.active = false;
            }
          }
        }
        tabState.push(clone(created));
        tabCreations.push(clone(props));
        return clone(created);
      },
      async update(id, patch) {
        const tab = tabState.find((candidate) => candidate.id === id);
        assert.ok(tab, `tab ${id} exists`);
        if (patch.active) {
          if (tab.failActivate) {
            throw new Error(`tab ${id} activation failed`);
          }
          const targetWindowId = typeof tab.windowId === "number" ? tab.windowId : currentWindowId;
          for (const candidate of tabState) {
            const candidateWindowId = typeof candidate.windowId === "number" ? candidate.windowId : currentWindowId;
            if (candidateWindowId === targetWindowId) {
              candidate.active = false;
            }
          }
        }
        Object.assign(tab, patch);
        tabUpdates.push({ id, patch: clone(patch) });
        return clone(tab);
      },
      async group({ tabIds, groupId }) {
        if (groupFailTabIds.length > 0 && tabIds.some((id) => groupFailTabIds.includes(id))) {
          throw new Error("tab group failed");
        }
        if (typeof groupId === "number") {
          const existing = groupState.find((group) => group.id === groupId);
          assert.ok(existing, `group ${groupId} exists`);
          for (const tabId of tabIds) {
            const tab = tabState.find((candidate) => candidate.id === tabId);
            if (tab) {
              tab.groupId = groupId;
            }
          }
          groupCreations.push({ id: groupId, tabIds: clone(tabIds), merged: true });
          return groupId;
        }
        const id = groupState.reduce((max, group) => Math.max(max, group.id), 0) + 1;
        let groupWindowId;
        for (const tabId of tabIds) {
          const tab = tabState.find((candidate) => candidate.id === tabId);
          if (tab) {
            tab.groupId = id;
            if (groupWindowId === undefined) {
              groupWindowId = typeof tab.windowId === "number" ? tab.windowId : currentWindowId;
            }
          }
        }
        // Real Firefox tab groups are window-scoped and always report a
        // windowId; window-filtered tabGroups.query must find a new group.
        groupState.push({
          id,
          title: "",
          collapsed: false,
          windowId: groupWindowId === undefined ? currentWindowId : groupWindowId,
        });
        groupCreations.push({ id, tabIds: clone(tabIds) });
        return id;
      },
      async remove(id) {
        if (remainingTabRemoveFailures > 0) {
          remainingTabRemoveFailures -= 1;
          throw new Error("tab removal failed");
        }
        const ids = Array.isArray(id) ? id : [id];
        for (const tabId of ids) {
          const index = tabState.findIndex((candidate) => candidate.id === tabId);
          if (index !== -1) tabState.splice(index, 1);
          removedTabs.push(tabId);
        }
      },
      async ungroup(ids) {
        const tabIds = Array.isArray(ids) ? ids : [ids];
        for (const tabId of tabIds) {
          const tab = tabState.find((candidate) => candidate.id === tabId);
          if (tab) {
            tab.groupId = -1;
          }
        }
      },
      async move(ids, { windowId }) {
        const tabIds = Array.isArray(ids) ? ids : [ids];
        for (const tabId of tabIds) {
          const tab = tabState.find((candidate) => candidate.id === tabId);
          if (tab) {
            tab.windowId = windowId;
          }
        }
        return clone(tabIds.map((tabId) => tabState.find((candidate) => candidate.id === tabId)).filter(Boolean));
      },
      async discard(id) {
        const ids = Array.isArray(id) ? id : [id];
        const discarded = [];
        for (const tabId of ids) {
          const tab = tabState.find((candidate) => candidate.id === tabId);
          assert.ok(tab, `tab ${tabId} exists`);
          tab.discarded = true;
          discardedTabs.push(tabId);
          discarded.push(clone(tab));
        }
        return Array.isArray(id) ? discarded : discarded[0];
      },
      async sendMessage(tabId, message) {
        tabMessages.push({ tabId, message: clone(message) });
        if (failTabMessage) {
          throw new Error("no receiver");
        }
        return undefined;
      },
      onCreated: { addListener: (listener) => tabCreatedListeners.push(listener) },
      onUpdated: { addListener: (listener) => tabUpdatedListeners.push(listener) },
    },
    commands: {
      onCommand: {
        addListener(listener) {
          commandListeners.push(listener);
        },
      },
      onChanged: {
        addListener(listener) {
          commandChangedListeners.push(listener);
        },
      },
      async getAll() {
        return [{ name: "search-tabs", shortcut: searchTabsShortcut }, ...clone(extraCommands)];
      },
      async reset(name) {
        // Firefox resetCommand emits no onChanged event.
        commandResets.push(name);
        searchTabsShortcut = "Ctrl+S";
      },
      async update({ name, shortcut }) {
        commandUpdates.push({ name, shortcut });
        const oldShortcut = searchTabsShortcut;
        searchTabsShortcut = shortcut;
        for (const listener of commandChangedListeners) {
          Promise.resolve().then(() => listener({ name, oldShortcut, newShortcut: shortcut }));
        }
      },
    },
  };

  if (containers !== null) {
    const containerState = clone(containers) || [];
    const event = {
      addListener(listener) {
        identityListeners.push(listener);
      },
    };
    browser.contextualIdentities = {
      async query(query = {}) {
        identityQueries.push(clone(query));
        return clone(containerState);
      },
      onCreated: event,
      onRemoved: event,
      onUpdated: event,
    };
  }

  if (!noHistoryApi) {
    browser.history = {
      async search(query) {
        historySearches.push(clone(query));
        return historyResults;
      },
    };
  }

  if (!noSearchApi) {
    browser.search = {
      async query(props) {
        // Real Firefox requires `text`; reject the wrong param shape so a
        // regression (e.g. passing `query` instead of `text`) is caught.
        if (!props || typeof props.text !== "string" || props.text === "") {
          throw new Error("search.query requires a non-empty text");
        }
        searchQueries.push(clone(props));
        if (failSearch) throw new Error("no engine");
      },
    };
  }

  class FakeWebSocket {
    static CLOSED = 3;
    static OPEN = 1;

    constructor(url) {
      this.url = url;
      this.readyState = 1;
      sockets.push(this);
    }

    send(data) {
      sentMessages.push(JSON.parse(data));
    }

    close() {
      this.readyState = FakeWebSocket.CLOSED;
      if (this.onclose) {
        this.onclose();
      }
    }
  }

  function fakeSetTimeout(callback, delay) {
    const id = nextTimerId;
    nextTimerId += 1;
    timers.set(id, { callback, delay });
    return id;
  }

  function fakeClearTimeout(id) {
    timers.delete(id);
  }

  async function fakeFetch(url, init) {
    fetchCalls.push({ url, init });
    if (typeof fetchHandler !== "function") {
      throw new Error("unexpected fetch: " + url);
    }
    return fetchHandler(url, init);
  }

  const context = {
    browser,
    console: testConsole,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    WebSocket: FakeWebSocket,
    fetch: fakeFetch,
    AbortController,
    URL,
    crypto: crypto.webcrypto,
    TextEncoder,
  };
  vm.createContext(context);
  vm.runInContext(backgroundSource, context, { filename: "background.js" });

  return {
    context,
    browser,
    storageData,
    sessionData,
    groupState,
    tabState,
    notifications,
    clearedNotifications,
    tabUpdates,
    openedOptions,
    storageListeners,
    commandChangedListeners,
    commandUpdates,
    commandResets,
    installedListeners,
    startupListeners,
    clickedListeners,
    buttonClickedListeners,
    messageListeners,
    sockets,
    sentMessages,
    groupCreations,
    fetchCalls,
    alarms,
    clearedAlarms,
    timers,
    consoleErrors,
    consoleWarnings,
    firstGroupUpdate,
    windowUpdates,
    removedTabs,
    discardedTabs,
    tabCreations,
    tabMessages,
    historySearches,
    searchQueries,
    syncData,
    syncSets,
    syncRemoves,
    identityQueries,
    identityListeners,
    commandListeners,
    tabCreatedListeners,
    tabUpdatedListeners,
    windowRemovedListeners,
    async fireWindowRemoved(windowId) {
      for (const listener of windowRemovedListeners) {
        await listener(windowId);
      }
    },
    browserActionState,
    browserActionCalls,
    async sendMessage(message) {
      for (const listener of messageListeners) {
        const result = listener(message);
        if (result && typeof result.then === "function") {
          await result;
        }
      }
    },
    async request(message) {
      for (const listener of messageListeners) {
        const result = listener(message);
        if (result !== false && result !== undefined) {
          return await result;
        }
      }
      return undefined;
    },
    async runCommand(name) {
      for (const listener of commandListeners) {
        await listener(name);
      }
    },
    async fireTabCreated(tab) {
      for (const listener of tabCreatedListeners) {
        await listener(tab);
      }
    },
    async fireTabUpdated(tabId, changeInfo, tab) {
      for (const listener of tabUpdatedListeners) {
        await listener(tabId, changeInfo, tab);
      }
    },
    runTimer(id) {
      const timer = timers.get(id);
      assert.ok(timer, `timer ${id} exists`);
      timers.delete(id);
      timer.callback();
    },
  };
}

function twoGroups() {
  return {
    groups: [
      { id: 1, title: "Work", collapsed: true },
      { id: 2, title: "Other", collapsed: false },
    ],
    tabs: [
      { id: 10, groupId: 1, active: false },
      { id: 20, groupId: 2, active: false },
    ],
  };
}

function lens(id, name, selectors, appleFocusIds = [], calendarPatterns = []) {
  return {
    id,
    name,
    icon: "target",
    color: null,
    groupSelectors: selectors,
    triggers: { appleFocusIds, calendarPatterns },
    createdAt: 1,
    updatedAt: 1,
  };
}

function nodeHmacHex(token, message) {
  return crypto.createHmac("sha256", Buffer.from(token, "utf8")).update(message).digest("hex");
}

async function sendSocketFrame(socket, message) {
  socket.onmessage({ data: JSON.stringify(message) });
  await settle();
}

async function authenticateBus(harness, token, nonce = "00112233445566778899aabbccddeeff") {
  const socket = harness.sockets[0];
  socket.onopen();
  await settle();

  await sendSocketFrame(socket, { type: "hello", schemaVersion: 1, payload: { nonce } });
  await waitFor(() => assert.equal(harness.sentMessages[0] && harness.sentMessages[0].type, "auth"));
  const auth = harness.sentMessages[0];
  assert.equal(
    auth.payload.mac,
    nodeHmacHex(token, `tabloupe-client|${nonce}|${auth.payload.clientNonce}`)
  );

  await sendSocketFrame(socket, {
    type: "authOk",
    schemaVersion: 1,
    payload: {
      mac: nodeHmacHex(token, `tabloupe-server|${auth.payload.clientNonce}|${nonce}`),
    },
  });
  await waitFor(() => assert.equal(harness.storageData.busPairingStatus, "paired"));
  return { socket, auth };
}

const BUS_TOKEN = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

async function authenticatedBusSocket(harness) {
  const { socket } = await authenticateBus(harness, BUS_TOKEN);
  return socket;
}


function createTabGroupPayload(overrides = {}) {
  return {
    requestId: "0123456789abcdef0123456789abcdef",
    title: "Bus Group",
    match: { urls: ["https://example.test/"] },
    ...overrides,
  };
}

async function authenticatedCreateTabGroupSocket(harness) {
  const socket = await authenticatedBusSocket(harness);
  await settle();
  harness.sentMessages.length = 0;
  return socket;
}

async function sendCreateTabGroupEnvelope(socket, payload) {
  await sendSocketFrame(socket, {
    type: "createTabGroup",
    schemaVersion: 1,
    payload,
  });
}

function createTabGroupResultPayloads(harness) {
  return harness.sentMessages
    .filter((frame) => frame.type === "createTabGroupResult")
    .map((frame) => frame.payload);
}

function lastCreateTabGroupResultPayload(harness) {
  const payloads = createTabGroupResultPayloads(harness);
  assert.ok(payloads.length > 0, "createTabGroupResult frame was sent");
  return payloads[payloads.length - 1];
}
test("badge error indicator takes priority and clears back to focus badge", async () => {
  const harness = createHarness();
  await settle();

  await harness.context.setFocusBadge({ text: "W", color: "#00C853", title: "Focus: Work" });
  assert.equal(harness.browserActionState.badgeText, "W");
  assert.equal(harness.browserActionState.badgeBackgroundColor, "#00C853");
  assert.equal(harness.browserActionState.title, "Focus: Work");

  await harness.context.setLastError("cloud_http_401", "Provider returned HTTP 401. Check your API key.");
  assert.equal(harness.browserActionState.badgeText, "!");
  assert.equal(harness.browserActionState.badgeBackgroundColor, "#B71C1C");
  assert.match(harness.browserActionState.title, /Provider returned HTTP 401\. Check your API key\./);

  await harness.context.clearLastError();
  assert.equal(harness.browserActionState.badgeText, "W");
  assert.equal(harness.browserActionState.badgeBackgroundColor, "#00C853");
  assert.equal(harness.browserActionState.title, "Focus: Work");
});

test("connection state tracks websocket open and close", async () => {
  const harness = createHarness();
  await settle();
  assert.equal(harness.storageData.connectionState, "reconnecting");

  harness.sockets[0].onopen();
  await settle();
  assert.equal(harness.storageData.connectionState, "connected");

  harness.sockets[0].close();
  await settle();
  assert.equal(harness.storageData.connectionState, "reconnecting");
});

test("connection state keeps a close update after a delayed open update", async () => {
  const harness = createHarness();
  await settle();

  const originalSet = harness.browser.storage.local.set;
  const delayedOpenWrite = deferred();
  let connectionWrites = 0;
  harness.browser.storage.local.set = async (values) => {
    if (values.connectionState && connectionWrites++ === 0) {
      delayedOpenWrite.started = true;
      await delayedOpenWrite.promise;
    }
    return originalSet(values);
  };

  harness.sockets[0].onopen();
  await waitFor(() => assert.equal(delayedOpenWrite.started, true));
  harness.sockets[0].close();
  delayedOpenWrite.resolve();

  await settle();
  assert.equal(harness.storageData.connectionState, "reconnecting");
});

test("AI grouping failure persists lastError and next success clears it", async () => {
  let fetchCount = 0;
  const harness = createHarness({
    storage: {
      aiGroupingEnabled: true,
      aiProvider: {
        kind: "custom",
        baseURL: "https://provider.example/v1",
        model: "test-model",
        apiKey: "secret",
      },
    },
    tabs: ungroupedTabs(),
    fetchHandler: async () => {
      fetchCount += 1;
      if (fetchCount === 1) {
        return { ok: false, status: 401 };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return { choices: [{ message: { content: "{\"groups\":[{\"topic\":\"Pair\",\"tabIndices\":[0,1]}]}" } }] };
        },
      };
    },
  });
  await settle();

  const failure = await harness.messageListeners[0]({ type: "ai-group-preview" });
  assert.equal(failure.ok, false);
  assert.equal(failure.error, "cloud_http_401");
  assert.equal(harness.storageData.lastError.code, "cloud_http_401");
  assert.equal(harness.storageData.lastError.message, "Provider returned HTTP 401. Check your API key.");
  assert.equal(harness.storageData.lastError.source, "ai");
  assert.equal(typeof harness.storageData.lastError.at, "number");

  const success = await harness.messageListeners[0]({ type: "ai-group-preview" });
  assert.equal(success.ok, true);
  assert.equal(harness.storageData.lastError, null);
});

test("fresh install leaves lenses empty and does not seed phantom defaults", async () => {
  const harness = createHarness();
  await settle();

  assert.equal(harness.storageData.lenses, undefined);
  assert.equal(harness.storageData[LEGACY_KEY], undefined);
  assert.equal(harness.storageData.schemaVersion, undefined);
});

test("upgrade migration imports legacy entries as lenses and is idempotent", async () => {
  const storage = {
    [LEGACY_KEY]: {
      "com.apple.focus.work": ["Work", "Docs*"],
      "com.apple.focus.deep-work": ["Docs*", "Work"],
      "com.apple.focus.personal": ["Personal"],
      "com.apple.focus.ignored": [],
    },
    focusCatalog: {
      "com.apple.focus.work": { name: "Work", icon: "briefcase", color: "#3366ff" },
      "com.apple.focus.personal": { name: "Personal", icon: "home", color: null },
    },
  };
  const harness = createHarness({ storage });
  await settle();

  assert.equal(harness.storageData.schemaVersion, 2);
  assert.deepEqual(harness.storageData.legacyFocusMappingsBackup, storage[LEGACY_KEY]);
  assert.deepEqual(harness.storageData.ignoredAppleFocusIds, ["com.apple.focus.ignored"]);
  assert.equal(harness.storageData.lenses.length, 2);

  const work = harness.storageData.lenses.find((entry) => entry.name === "Work");
  assert.ok(work.id.startsWith("lens_"));
  assert.deepEqual(work.groupSelectors, [
    { type: "title", value: "Work" },
    { type: "glob", value: "Docs*" },
  ]);
  assert.deepEqual([...work.triggers.appleFocusIds].sort(), ["com.apple.focus.deep-work", "com.apple.focus.work"]);
  assert.deepEqual([...work.migratedFrom.focusIds].sort(), ["com.apple.focus.deep-work", "com.apple.focus.work"]);
  assert.equal(work.icon, "briefcase");
  assert.equal(work.color, "#3366ff");

  const personal = harness.storageData.lenses.find((entry) => entry.name === "Personal");
  assert.deepEqual(personal.groupSelectors, [{ type: "title", value: "Personal" }]);
  const snapshot = JSON.stringify(harness.storageData);
  await harness.context.migrateToLensesV2();
  assert.equal(JSON.stringify(harness.storageData), snapshot);
});

test("focusCatalog envelope caches the id -> {name, icon, color} table", async () => {
  const harness = createHarness(twoGroups());
  await settle();

  await harness.context.handleMessage({
    type: "focusCatalog",
    schemaVersion: 1,
    ts: 0,
    payload: { entries: {
      "com.apple.focus.work": { name: "Work", icon: "briefcase", color: "#c678dd" },
      "com.apple.focus.custom": { name: "Custom", icon: "target", color: null },
    } },
  });

  assert.deepEqual(harness.storageData.focusCatalog["com.apple.focus.work"], { name: "Work", icon: "briefcase", color: "#c678dd" });
  assert.equal(harness.storageData.focusCatalog["com.apple.focus.custom"].name, "Custom");
});

test("lens-activate expands matching groups, collapses non-matches, and persists the active lens", async () => {
  const harness = createHarness({
    storage: { lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }])] },
    groups: [
      { id: 1, title: "Work", collapsed: true },
      { id: 2, title: "Other", collapsed: false },
    ],
    tabs: [
      { id: 10, groupId: 1, active: false },
      { id: 20, groupId: 2, active: true },
    ],
  });
  await settle();

  const result = await harness.request({ type: "lens-activate", windowId: 1, view: { kind: "lens", lensId: "lens_work" } });

  assert.equal(result.ok, true);
  assert.equal(harness.groupState.find((group) => group.title === "Work").collapsed, false);
  assert.equal(harness.groupState.find((group) => group.title === "Other").collapsed, true);
  assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_work" });
  assert.equal(harness.storageData.lastActivation.trigger, "manual");
  assert.deepEqual(harness.storageData.expandedGroups, ["Work"]);
  assert.deepEqual(harness.storageData.collapsedGroups, ["Other"]);
  assert.ok(harness.tabUpdates.some((entry) => entry.id === 10 && entry.patch.active === true));
});

test("saving untitled groups preserves an exact selector through reload and activation", async () => {
  const harness = createHarness({
    groups: [{ id: 1, windowId: 1, title: "", collapsed: true }],
    tabs: [{ id: 10, windowId: 1, groupId: 1, active: false }],
  });
  await settle();
  const saved = await harness.request({ type: "lens-save", source: "window", windowId: 1, name: "Untitled work" });
  assert.equal(saved.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(saved.lens.groupSelectors)), [{ type: "title", value: "" }]);
  const reloaded = createHarness({
    storage: harness.storageData,
    groups: [
      { id: 1, windowId: 1, title: "", collapsed: true },
      { id: 2, windowId: 1, title: "Other", collapsed: false },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: false },
      { id: 20, windowId: 1, groupId: 2, active: true },
    ],
  });
  await settle();
  const result = await reloaded.request({
    type: "lens-activate", windowId: 1, view: { kind: "lens", lensId: saved.lens.id },
  });
  assert.equal(result.ok, true);
  assert.equal(reloaded.groupState.find((group) => group.id === 1).collapsed, false);
  assert.equal(reloaded.groupState.find((group) => group.id === 2).collapsed, true);
});

test("lens-activate all expands all groups and persists the all view", async () => {
  const harness = createHarness({
    storage: { activeView: { kind: "lens", lensId: "lens_work" } },
    groups: [
      { id: 1, title: "Work", collapsed: true },
      { id: 2, title: "Other", collapsed: true },
    ],
  });
  await settle();

  const result = await harness.request({ type: "lens-activate", windowId: 1, view: { kind: "all" } });

  assert.equal(result.ok, true);
  assert.equal(harness.groupState.every((group) => group.collapsed === false), true);
  assert.deepEqual(harness.storageData.activeView, { kind: "all" });
  assert.equal(harness.storageData.lastAction, "expanded_all");
});

test("transient activation is scoped to the window and does not change persisted activeView", async () => {
  const harness = createHarness({
    storage: {
      activeView: { kind: "lens", lensId: "lens_work" },
      // The persisted view must reference a lens that exists; a dangling id now
      // resolves to All groups.
      lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }])],
    },
    groups: [
      { id: 1, windowId: 1, title: "Work", collapsed: true },
      { id: 2, windowId: 1, title: "Other", collapsed: false },
      { id: 3, windowId: 2, title: "Work", collapsed: true },
      { id: 4, windowId: 2, title: "Other", collapsed: false },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: false },
      { id: 20, windowId: 1, groupId: 2, active: true },
      { id: 30, windowId: 2, groupId: 3, active: false },
      { id: 40, windowId: 2, groupId: 4, active: true },
    ],
  });
  await settle();

  await harness.request({
    type: "lens-activate",
    windowId: 1,
    view: { kind: "transient", label: "Work only", selectors: [{ type: "title", value: "Work" }] },
  });

  assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_work" });
  assert.equal(harness.groupState.find((group) => group.id === 1).collapsed, false);
  assert.equal(harness.groupState.find((group) => group.id === 2).collapsed, true);
  assert.equal(harness.groupState.find((group) => group.id === 3).collapsed, true);
  assert.equal(harness.groupState.find((group) => group.id === 4).collapsed, false);

  const state1 = await harness.request({ type: "lens-state", windowId: 1 });
  const state2 = await harness.request({ type: "lens-state", windowId: 2 });
  assert.equal(state1.activeView.kind, "transient");
  assert.deepEqual(state2.activeView, { kind: "lens", lensId: "lens_work" });
});

test("Apple Focus envelope activates the bound lens and records detected modes", async () => {
  const harness = createHarness({
    storage: { lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }], ["com.apple.focus.work"])] },
    ...twoGroups(),
  });
  await settle();

  await harness.context.handleMessage({
    type: "focus",
    schemaVersion: 1,
    ts: 0,
    payload: { focus: { id: "com.apple.focus.work", name: "Work", icon: "briefcase", color: "#c678dd" } },
  });

  assert.equal(harness.storageData.lastFocusSeen, "com.apple.focus.work");
  assert.ok(harness.storageData.seenFocusIds["com.apple.focus.work"].firstSeen > 0);
  assert.equal(harness.storageData.lastAction, "applied");
  assert.equal(harness.groupState.find((group) => group.title === "Work").collapsed, false);
  assert.equal(harness.groupState.find((group) => group.title === "Other").collapsed, true);
  assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_work" });
  assert.equal(harness.storageData.lastActivation.trigger, "appleFocus");
  assert.equal(harness.storageData.focusCatalog["com.apple.focus.work"].name, "Work");
});

test("same-id Apple Focus rebroadcast after manual activation is a no-op", async () => {
  const harness = createHarness({
    storage: {
      lenses: [
        lens("lens_work", "Work", [{ type: "title", value: "Work" }], ["com.apple.focus.work"]),
        lens("lens_other", "Other", [{ type: "title", value: "Other" }]),
      ],
    },
    groups: [
      { id: 1, title: "Work", collapsed: true },
      { id: 2, title: "Other", collapsed: false },
    ],
    tabs: [
      { id: 10, groupId: 1, active: false },
      { id: 20, groupId: 2, active: true },
    ],
  });
  await settle();

  await harness.context.handleMessage({ type: "focus", schemaVersion: 1, ts: 0, payload: { focus: { id: "com.apple.focus.work" } } });
  await harness.request({ type: "lens-activate", windowId: 1, view: { kind: "lens", lensId: "lens_other" } });
  assert.equal(harness.groupState.find((group) => group.title === "Work").collapsed, true);
  assert.equal(harness.groupState.find((group) => group.title === "Other").collapsed, false);

  await harness.context.handleMessage({ type: "focus", schemaVersion: 1, ts: 1, payload: { focus: { id: "com.apple.focus.work" } } });

  assert.equal(harness.groupState.find((group) => group.title === "Work").collapsed, true);
  assert.equal(harness.groupState.find((group) => group.title === "Other").collapsed, false);
  assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_other" });
});

test("Apple Focus off returns to fallback only while automation owns the view", async () => {
  const harness = createHarness({
    storage: {
      automationFallback: { kind: "lens", lensId: "lens_other" },
      lenses: [
        lens("lens_work", "Work", [{ type: "title", value: "Work" }], ["com.apple.focus.work"]),
        lens("lens_other", "Other", [{ type: "title", value: "Other" }]),
      ],
    },
    groups: [
      { id: 1, title: "Work", collapsed: true },
      { id: 2, title: "Other", collapsed: false },
    ],
    tabs: [
      { id: 10, groupId: 1, active: false },
      { id: 20, groupId: 2, active: true },
    ],
  });
  await settle();

  await harness.context.handleMessage({ type: "focus", schemaVersion: 1, ts: 0, payload: { focus: { id: "com.apple.focus.work" } } });
  await harness.context.handleMessage({ type: "focus", schemaVersion: 1, ts: 1, payload: { focus: null } });
  assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_other" });
  assert.equal(harness.groupState.find((group) => group.title === "Work").collapsed, true);
  assert.equal(harness.groupState.find((group) => group.title === "Other").collapsed, false);

  await harness.context.handleMessage({ type: "focus", schemaVersion: 1, ts: 2, payload: { focus: { id: "com.apple.focus.work" } } });
  await harness.request({ type: "lens-activate", windowId: 1, view: { kind: "all" } });
  await harness.context.handleMessage({ type: "focus", schemaVersion: 1, ts: 3, payload: { focus: null } });
  assert.deepEqual(harness.storageData.activeView, { kind: "all" });
  assert.equal(harness.groupState.every((group) => group.collapsed === false), true);
});

test("Calendar events activate glob and exact-title lenses without substring matches", async () => {
  const exactStart = "2026-07-07T09:00:00.000Z";
  const globStart = "2026-07-07T10:00:00.000Z";
  const harness = createHarness({
    storage: {
      busToken: BUS_TOKEN,
      lenses: [
        lens("lens_substring", "Substring", [{ type: "title", value: "Substring" }], [], ["Hands"]),
        lens("lens_exact", "Exact", [{ type: "title", value: "Exact" }], [], ["All Hands"]),
        lens("lens_glob", "Glob", [{ type: "title", value: "Glob" }], [], ["Sprint *"]),
      ],
    },
    groups: [
      { id: 1, title: "Substring", collapsed: false },
      { id: 2, title: "Exact", collapsed: true },
      { id: 3, title: "Glob", collapsed: true },
    ],
    tabs: [
      { id: 10, groupId: 1, active: true },
      { id: 20, groupId: 2, active: false },
      { id: 30, groupId: 3, active: false },
    ],
  });
  await settle();
  const socket = await authenticatedBusSocket(harness);

  await sendSocketFrame(socket, {
    type: "calendarEvents",
    schemaVersion: 1,
    payload: { events: [{ id: "evt-exact", title: "All Hands", start: exactStart }] },
  });
  await waitFor(() => assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_exact" }));
  assert.equal(harness.storageData.lastActivation.trigger, "calendar");
  assert.equal(harness.storageData.lastActivation.triggerId, `evt-exact|${exactStart}`);
  assert.equal(harness.storageData.lastAppliedCalendarTriggerId, `evt-exact|${exactStart}`);
  assert.equal(harness.groupState.find((group) => group.title === "Substring").collapsed, true);
  assert.equal(harness.groupState.find((group) => group.title === "Exact").collapsed, false);

  await sendSocketFrame(socket, {
    type: "calendarEvents",
    schemaVersion: 1,
    payload: { events: [{ id: "evt-glob", title: "Sprint Planning", start: globStart }] },
  });
  await waitFor(() => assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_glob" }));
  assert.equal(harness.storageData.lastActivation.trigger, "calendar");
  assert.equal(harness.storageData.lastActivation.triggerId, `evt-glob|${globStart}`);
  assert.equal(harness.storageData.lastAppliedCalendarTriggerId, `evt-glob|${globStart}`);
  assert.equal(harness.groupState.find((group) => group.title === "Glob").collapsed, false);
});

test("Calendar events choose the earliest start and use lens order for equal starts", async () => {
  const earlyStart = "2026-07-07T08:30:00.000Z";
  const laterStart = "2026-07-07T09:30:00.000Z";
  const earliestHarness = createHarness({
    storage: {
      busToken: BUS_TOKEN,
      lenses: [
        lens("lens_later", "Later", [], [], ["Later"]),
        lens("lens_early", "Early", [], [], ["Early"]),
      ],
    },
  });
  await settle();
  const earliestSocket = await authenticatedBusSocket(earliestHarness);

  await sendSocketFrame(earliestSocket, {
    type: "calendarEvents",
    schemaVersion: 1,
    payload: {
      events: [
        { id: "evt-later", title: "Later", start: laterStart },
        { id: "evt-early", title: "Early", start: earlyStart },
      ],
    },
  });
  await waitFor(() => assert.deepEqual(earliestHarness.storageData.activeView, { kind: "lens", lensId: "lens_early" }));
  assert.equal(earliestHarness.storageData.lastActivation.triggerId, `evt-early|${earlyStart}`);

  const tieStart = "2026-07-07T11:00:00.000Z";
  const tieHarness = createHarness({
    storage: {
      busToken: BUS_TOKEN,
      lenses: [
        lens("lens_first", "First", [], [], ["First"]),
        lens("lens_second", "Second", [], [], ["Second"]),
      ],
    },
  });
  await settle();
  const tieSocket = await authenticatedBusSocket(tieHarness);

  await sendSocketFrame(tieSocket, {
    type: "calendarEvents",
    schemaVersion: 1,
    payload: {
      events: [
        { id: "evt-second", title: "Second", start: tieStart },
        { id: "evt-first", title: "First", start: tieStart },
      ],
    },
  });
  await waitFor(() => assert.deepEqual(tieHarness.storageData.activeView, { kind: "lens", lensId: "lens_first" }));
  assert.equal(tieHarness.storageData.lastActivation.triggerId, `evt-first|${tieStart}`);
});

test("Calendar rebroadcast does not override a manual switch for the same event", async () => {
  const start = "2026-07-07T12:00:00.000Z";
  const harness = createHarness({
    storage: {
      busToken: BUS_TOKEN,
      lenses: [
        lens("lens_calendar", "Calendar", [{ type: "title", value: "Calendar" }], [], ["Calendar Sync"]),
        lens("lens_manual", "Manual", [{ type: "title", value: "Manual" }]),
      ],
    },
    groups: [
      { id: 1, title: "Calendar", collapsed: true },
      { id: 2, title: "Manual", collapsed: true },
    ],
    tabs: [
      { id: 10, groupId: 1, active: false },
      { id: 20, groupId: 2, active: false },
    ],
  });
  await settle();
  const socket = await authenticatedBusSocket(harness);
  const frame = {
    type: "calendarEvents",
    schemaVersion: 1,
    payload: { events: [{ id: "evt-manual-guard", title: "Calendar Sync", start }] },
  };

  await sendSocketFrame(socket, frame);
  await waitFor(() => assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_calendar" }));
  await harness.request({ type: "lens-activate", windowId: 1, view: { kind: "lens", lensId: "lens_manual" } });
  await waitFor(() => assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_manual" }));

  await sendSocketFrame(socket, frame);
  await settle();
  assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_manual" });
  assert.equal(harness.storageData.lastActivation.trigger, "manual");
  assert.equal(harness.groupState.find((group) => group.title === "Calendar").collapsed, true);
  assert.equal(harness.groupState.find((group) => group.title === "Manual").collapsed, false);
});

test("Calendar event-gone fallback only applies while calendar owns the view", async () => {
  const start = "2026-07-07T13:00:00.000Z";
  const event = { id: "evt-fallback", title: "Calendar Sync", start };
  const harness = createHarness({
    storage: {
      busToken: BUS_TOKEN,
      automationFallback: { kind: "lens", lensId: "lens_fallback" },
      lenses: [
        lens("lens_calendar", "Calendar", [{ type: "title", value: "Calendar" }], [], ["Calendar Sync"]),
        lens("lens_fallback", "Fallback", [{ type: "title", value: "Fallback" }]),
      ],
    },
    groups: [
      { id: 1, title: "Calendar", collapsed: true },
      { id: 2, title: "Fallback", collapsed: true },
    ],
    tabs: [
      { id: 10, groupId: 1, active: false },
      { id: 20, groupId: 2, active: false },
    ],
  });
  await settle();
  const socket = await authenticatedBusSocket(harness);

  await sendSocketFrame(socket, { type: "calendarEvents", schemaVersion: 1, payload: { events: [event] } });
  await waitFor(() => assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_calendar" }));
  await sendSocketFrame(socket, { type: "calendarEvents", schemaVersion: 1, payload: { events: [] } });
  await waitFor(() => assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_fallback" }));
  assert.equal(harness.storageData.lastAppliedCalendarTriggerId, null);
  assert.equal(harness.groupState.find((group) => group.title === "Calendar").collapsed, true);
  assert.equal(harness.groupState.find((group) => group.title === "Fallback").collapsed, false);

  const manualHarness = createHarness({
    storage: {
      busToken: BUS_TOKEN,
      automationFallback: { kind: "lens", lensId: "lens_fallback" },
      lenses: [
        lens("lens_calendar", "Calendar", [{ type: "title", value: "Calendar" }], [], ["Calendar Sync"]),
        lens("lens_fallback", "Fallback", [{ type: "title", value: "Fallback" }]),
      ],
    },
    groups: [
      { id: 1, title: "Calendar", collapsed: true },
      { id: 2, title: "Fallback", collapsed: true },
    ],
    tabs: [
      { id: 10, groupId: 1, active: false },
      { id: 20, groupId: 2, active: false },
    ],
  });
  await settle();
  const manualSocket = await authenticatedBusSocket(manualHarness);

  await sendSocketFrame(manualSocket, { type: "calendarEvents", schemaVersion: 1, payload: { events: [event] } });
  await waitFor(() => assert.deepEqual(manualHarness.storageData.activeView, { kind: "lens", lensId: "lens_calendar" }));
  await manualHarness.request({ type: "lens-activate", windowId: 1, view: { kind: "all" } });
  await waitFor(() => assert.deepEqual(manualHarness.storageData.activeView, { kind: "all" }));
  await sendSocketFrame(manualSocket, { type: "calendarEvents", schemaVersion: 1, payload: { events: [] } });
  await settle();
  assert.deepEqual(manualHarness.storageData.activeView, { kind: "all" });
  assert.equal(manualHarness.storageData.lastActivation.trigger, "manual");
  assert.equal(manualHarness.groupState.every((group) => group.collapsed === false), true);
});

test("Malformed Calendar events are ignored without closing the bus", async () => {
  const harness = createHarness({
    storage: {
      busToken: BUS_TOKEN,
      lenses: [lens("lens_calendar", "Calendar", [], [], ["Calendar Sync"])],
    },
  });
  await settle();
  const socket = await authenticatedBusSocket(harness);

  await sendSocketFrame(socket, {
    type: "calendarEvents",
    schemaVersion: 1,
    payload: { events: { id: "not-an-array", title: "Calendar Sync", start: "2026-07-07T14:00:00.000Z" } },
  });
  await sendSocketFrame(socket, {
    type: "calendarEvents",
    schemaVersion: 1,
    payload: {
      events: [
        { id: "missing-title", start: "2026-07-07T14:00:00.000Z" },
        { id: "missing-start", title: "Calendar Sync" },
        null,
      ],
    },
  });
  await settle();

  assert.equal(harness.storageData.activeView, undefined);
  assert.equal(harness.storageData.lastAppliedCalendarTriggerId, undefined);
  assert.equal(socket.readyState, 1);
  assert.deepEqual(harness.consoleErrors, []);
});

test("createTabGroup ignores legacy sockets and processes authenticated frames", async () => {
  const payload = createTabGroupPayload({
    match: { urls: ["https://auth.test/"] },
  });
  const legacyHarness = createHarness({
    storage: { busToken: BUS_TOKEN },
    tabs: [{ id: 10, windowId: 1, url: "https://auth.test/", groupId: -1 }],
  });
  await settle();
  const legacySocket = legacyHarness.sockets[0];
  legacySocket.onopen();
  await settle();

  await sendCreateTabGroupEnvelope(legacySocket, payload);

  assert.equal(legacyHarness.groupCreations.length, 0);
  assert.equal(createTabGroupResultPayloads(legacyHarness).length, 0);

  const authenticatedHarness = createHarness({
    storage: { busToken: BUS_TOKEN },
    tabs: [{ id: 10, windowId: 1, url: "https://auth.test/", groupId: -1 }],
  });
  await settle();
  const socket = await authenticatedCreateTabGroupSocket(authenticatedHarness);

  await sendCreateTabGroupEnvelope(socket, payload);

  const result = lastCreateTabGroupResultPayload(authenticatedHarness);
  assert.equal(result.requestId, payload.requestId);
  assert.equal(result.ok, true);
  assert.deepEqual(result.grouped, ["https://auth.test/"]);
  assert.equal(authenticatedHarness.groupCreations.length, 1);
});

test("createTabGroup validation rejects invalid payloads before grouping", async () => {
  const cases = [
    {
      name: "missing title",
      payload: {
        requestId: "11111111111111111111111111111111",
        match: { urls: ["https://valid.test/"] },
      },
    },
    {
      name: "empty urls",
      payload: createTabGroupPayload({
        requestId: "22222222222222222222222222222222",
        match: { urls: [] },
      }),
    },
    {
      name: "too many urls",
      payload: createTabGroupPayload({
        requestId: "33333333333333333333333333333333",
        match: { urls: Array.from({ length: 65 }, (_, index) => `https://many.test/${index}`) },
      }),
    },
    {
      name: "non-string url",
      payload: createTabGroupPayload({
        requestId: "44444444444444444444444444444444",
        match: { urls: ["https://valid.test/", 42] },
      }),
    },
  ];

  for (const { name, payload } of cases) {
    const harness = createHarness({
      storage: { busToken: BUS_TOKEN },
      tabs: [{ id: 10, windowId: 1, url: "https://valid.test/", groupId: -1 }],
    });
    await settle();
    const socket = await authenticatedCreateTabGroupSocket(harness);

    await sendCreateTabGroupEnvelope(socket, payload);

    const result = lastCreateTabGroupResultPayload(harness);
    assert.equal(result.requestId, payload.requestId, name);
    assert.equal(result.ok, false, name);
    assert.equal(result.error, "invalid_payload", name);
    assert.deepEqual(result.grouped, [], name);
    assert.deepEqual(result.skipped, [], name);
    assert.equal(harness.groupCreations.length, 0, name);
  }
});

test("createTabGroup matches exact and fragmentless URLs and skips unsuitable tabs", async () => {
  const harness = createHarness({
    storage: { busToken: BUS_TOKEN },
    tabs: [
      { id: 10, windowId: 1, url: "https://exact.test/", groupId: -1 },
      { id: 11, windowId: 1, url: "https://fragment.test/path#open", groupId: -1 },
      { id: 12, windowId: 1, url: "https://pinned.test/", groupId: -1, pinned: true },
      { id: 13, windowId: 2, url: "https://other-window.test/", groupId: -1 },
    ],
  });
  await settle();
  const socket = await authenticatedCreateTabGroupSocket(harness);
  const payload = createTabGroupPayload({
    requestId: "55555555555555555555555555555555",
    match: {
      urls: [
        "https://exact.test/",
        "https://fragment.test/path#request",
        "https://missing.test/",
        "https://pinned.test/",
        "https://other-window.test/",
      ],
    },
  });

  await sendCreateTabGroupEnvelope(socket, payload);

  const result = lastCreateTabGroupResultPayload(harness);
  assert.equal(result.requestId, payload.requestId);
  assert.equal(result.ok, true);
  assert.equal(result.windowId, 1);
  assert.deepEqual(result.grouped, [
    "https://exact.test/",
    "https://fragment.test/path#open",
  ]);
  assert.deepEqual(result.skipped, [
    { url: "https://missing.test/", reason: "not_found" },
    { url: "https://pinned.test/", reason: "pinned" },
    { url: "https://other-window.test/", reason: "cross_window" },
  ]);
  assert.deepEqual(harness.groupCreations, [{ id: result.groupId, tabIds: [10, 11] }]);
});

test("createTabGroup revalidates tabs after waiting for the window lock", async () => {
  const harness = createHarness({
    tabs: [{ id: 10, windowId: 1, url: "https://shared.test/", groupId: -1 }],
  });
  await settle();

  const originalQuery = harness.browser.tabGroups.query;
  const firstGroupQuery = deferred();
  let groupQueries = 0;
  harness.browser.tabGroups.query = async (query) => {
    if (groupQueries++ === 0) {
      firstGroupQuery.started = true;
      await firstGroupQuery.promise;
    }
    return originalQuery(query);
  };

  const first = harness.context.createTabGroupFromRequest({
    title: "First",
    color: null,
    urls: ["https://shared.test/"],
    windowId: 1,
  });
  await waitFor(() => assert.equal(firstGroupQuery.started, true));
  const second = harness.context.createTabGroupFromRequest({
    title: "Second",
    color: null,
    urls: ["https://shared.test/"],
    windowId: 1,
  });
  firstGroupQuery.resolve();

  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.equal(firstResult.ok, true);
  assert.equal(secondResult.ok, false);
  assert.deepEqual(clone(secondResult.skipped), [{ url: "https://shared.test/", reason: "already_grouped_elsewhere" }]);
  assert.equal(harness.groupState.length, 1);
  assert.equal(harness.groupState[0].title, "First");
  assert.equal(vm.runInContext("groupingLocks.size", harness.context), 0);
});

test("createTabGroup respects an explicit target window", async () => {
  const harness = createHarness({
    storage: { busToken: BUS_TOKEN },
    tabs: [
      { id: 10, windowId: 1, url: "https://wrong-window.test/", groupId: -1 },
      { id: 20, windowId: 2, url: "https://target-window.test/", groupId: -1 },
    ],
  });
  await settle();
  const socket = await authenticatedCreateTabGroupSocket(harness);
  const payload = createTabGroupPayload({
    requestId: "66666666666666666666666666666666",
    windowId: 2,
    match: { urls: ["https://wrong-window.test/", "https://target-window.test/"] },
  });

  await sendCreateTabGroupEnvelope(socket, payload);

  const result = lastCreateTabGroupResultPayload(harness);
  assert.equal(result.requestId, payload.requestId);
  assert.equal(result.ok, true);
  assert.equal(result.windowId, 2);
  assert.deepEqual(result.grouped, ["https://target-window.test/"]);
  assert.deepEqual(result.skipped, [
    { url: "https://wrong-window.test/", reason: "cross_window" },
  ]);
  assert.deepEqual(harness.groupCreations, [{ id: result.groupId, tabIds: [20] }]);
});

test("createTabGroup merges same-title groups and is idempotent for tabs already in the target group", async () => {
  const groupFailTabIds = [];
  const harness = createHarness({
    storage: { busToken: BUS_TOKEN },
    groups: [{ id: 42, windowId: 1, title: "Bus Group", color: "red", collapsed: false }],
    tabs: [
      { id: 10, windowId: 1, url: "https://new.test/", groupId: -1 },
      { id: 11, windowId: 1, url: "https://already.test/", groupId: 42 },
    ],
    groupFailTabIds,
  });
  await settle();
  const socket = await authenticatedCreateTabGroupSocket(harness);
  const payload = createTabGroupPayload({
    requestId: "77777777777777777777777777777777",
    match: { urls: ["https://new.test/", "https://already.test/"] },
  });

  await sendCreateTabGroupEnvelope(socket, payload);

  const first = lastCreateTabGroupResultPayload(harness);
  assert.equal(first.requestId, payload.requestId);
  assert.equal(first.ok, true);
  assert.equal(first.groupId, 42);
  assert.deepEqual(first.grouped, ["https://already.test/", "https://new.test/"]);
  assert.deepEqual(first.skipped, []);
  assert.deepEqual(harness.groupCreations, [{ id: 42, tabIds: [10], merged: true }]);
  assert.equal(harness.groupState.find((group) => group.id === 42).color, "red");

  groupFailTabIds.push(10, 11);
  await sendCreateTabGroupEnvelope(socket, payload);

  const second = lastCreateTabGroupResultPayload(harness);
  assert.equal(second.requestId, payload.requestId);
  assert.equal(second.ok, true);
  assert.equal(second.groupId, 42);
  assert.deepEqual(second.grouped, ["https://new.test/", "https://already.test/"]);
  assert.deepEqual(second.skipped, []);
  assert.equal(harness.groupCreations.length, 1);
});

test("createTabGroup reports no_tabs_matched with exact result arrays when every URL is absent", async () => {
  const harness = createHarness({
    storage: { busToken: BUS_TOKEN },
    tabs: [{ id: 10, windowId: 1, url: "https://other.test/", groupId: -1 }],
  });
  await settle();
  const socket = await authenticatedCreateTabGroupSocket(harness);
  const payload = createTabGroupPayload({
    requestId: "88888888888888888888888888888888",
    match: { urls: ["https://missing.test/"] },
  });

  await sendCreateTabGroupEnvelope(socket, payload);

  assert.deepEqual(lastCreateTabGroupResultPayload(harness), {
    requestId: payload.requestId,
    ok: false,
    groupId: null,
    windowId: null,
    grouped: [],
    skipped: [{ url: "https://missing.test/", reason: "not_found" }],
    error: "no_tabs_matched",
  });
  assert.equal(harness.groupCreations.length, 0);
});

test("unbound Apple Focus leaves groups untouched and prompts to bind in options", async () => {
  const fixture = twoGroups();
  const harness = createHarness(fixture);
  await settle();

  await harness.context.handleMessage({ type: "focus", schemaVersion: 1, ts: 0, payload: { focus: { id: "com.apple.focus.custom" } } });

  assert.equal(harness.groupState.find((group) => group.title === "Work").collapsed, true);
  assert.equal(harness.groupState.find((group) => group.title === "Other").collapsed, false);
  assert.equal(harness.storageData.lastAction, "unmapped_focus_id");
  assert.equal(harness.storageData.unmappedFocusId, "com.apple.focus.custom");
  assert.equal(harness.notifications.length, 1);
  assert.equal(harness.notifications[0][0], "focus-unmapped-current");
  assert.match(harness.notifications[0][1].message, /bind it to a lens/);
});

test("unbound Apple Focus replaces the prior notice and clears it when the id is linked", async () => {
  const harness = createHarness({
    storage: {
      lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }])],
    },
  });
  await settle();

  await harness.context.handleMessage({ type: "focus", schemaVersion: 1, ts: 0, payload: { focus: { id: "com.apple.focus.first" } } });
  await harness.context.handleMessage({ type: "focus", schemaVersion: 1, ts: 1, payload: { focus: { id: "com.apple.focus.second" } } });

  assert.deepEqual(harness.notifications.map(([id]) => id), [
    "focus-unmapped-current",
    "focus-unmapped-current",
  ]);
  assert.equal(harness.storageData.unmappedFocusId, "com.apple.focus.second");

  const result = await harness.request({
    type: "lens-link-focus",
    lensId: "lens_work",
    focusId: "com.apple.focus.second",
  });

  assert.equal(result.ok, true);
  assert.deepEqual(harness.clearedNotifications, ["focus-unmapped-current"]);
  assert.equal(harness.storageData.unmappedFocusId, null);
});

test("lens-state returns multi-lens savedIn annotations and feature flags", async () => {
  const harness = createHarness({
    storage: {
      activeView: { kind: "lens", lensId: "lens_work" },
      aiGroupingEnabled: true,
      lenses: [
        lens("lens_work", "Work", [{ type: "title", value: "Work" }], ["com.apple.focus.work"]),
        lens("lens_client", "Client", [{ type: "glob", value: "Work*" }]),
      ],
    },
    groups: [
      { id: 1, windowId: 7, title: "Work", color: "blue", collapsed: false },
      { id: 2, windowId: 7, title: "Other", color: "red", collapsed: false },
    ],
  });
  await settle();
  harness.sockets[0].onopen();
  await settle();

  const state = await harness.request({ type: "lens-state", windowId: 7 });

  assert.deepEqual(state.activeView, { kind: "lens", lensId: "lens_work" });
  assert.equal(state.lastActivation, null);
  assert.deepEqual(state.lenses.map((entry) => ({ id: entry.id, active: entry.active })), [
    { id: "lens_work", active: true },
    { id: "lens_client", active: false },
  ]);
  assert.deepEqual(state.currentGroups.find((group) => group.title === "Work").savedIn, ["Work", "Client"]);
  assert.deepEqual(state.currentGroups.find((group) => group.title === "Other").savedIn, []);
  assert.equal(state.hasGroups, true);
  assert.equal(state.hasAppleBinding, true);
  assert.equal(state.aiEnabled, true);
});

test("non-focus state envelopes are ignored", async () => {
  const harness = createHarness({
    storage: { lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }], ["com.apple.focus.work"])] },
    ...twoGroups(),
  });
  await settle();

  await harness.context.handleMessage({ type: "focus", schemaVersion: 1, ts: 0, payload: { focus: { id: "com.apple.focus.work" } } });
  await harness.context.handleMessage({ type: "bluetooth", schemaVersion: 1, ts: 1, payload: { available: true, devices: [] } });

  assert.equal(harness.groupState.find((group) => group.title === "Work").collapsed, false);
  assert.equal(harness.groupState.find((group) => group.title === "Other").collapsed, true);
});

test("matching lens groups are activated in each window before other groups collapse", async () => {
  const harness = createHarness({
    storage: { lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }])] },
    groups: [
      { id: 1, windowId: 1, title: "Work", collapsed: true },
      { id: 2, windowId: 1, title: "Other", collapsed: false },
      { id: 3, windowId: 2, title: "Work", collapsed: true },
      { id: 4, windowId: 2, title: "Other", collapsed: false },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: false },
      { id: 20, windowId: 1, groupId: 2, active: true },
      { id: 30, windowId: 2, groupId: 3, active: false },
      { id: 40, windowId: 2, groupId: 4, active: true },
    ],
  });
  await settle();

  await harness.request({ type: "lens-activate", windowId: 1, view: { kind: "lens", lensId: "lens_work" } });

  assert.equal(harness.storageData.lastAction, "applied");
  assert.equal(harness.groupState.find((group) => group.id === 1).collapsed, false);
  assert.equal(harness.groupState.find((group) => group.id === 2).collapsed, true);
  assert.equal(harness.groupState.find((group) => group.id === 3).collapsed, false);
  assert.equal(harness.groupState.find((group) => group.id === 4).collapsed, true);
  assert.equal(harness.tabState.find((tab) => tab.id === 10).active, true);
  assert.equal(harness.tabState.find((tab) => tab.id === 30).active, true);
});

test("lens activation keeps an ungrouped active tab in the foreground", async () => {
  const harness = createHarness({
    storage: { lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }])] },
    groups: [
      { id: 1, windowId: 1, title: "Work", collapsed: true },
      { id: 2, windowId: 1, title: "Other", collapsed: false },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: false },
      { id: 20, windowId: 1, groupId: 2, active: false },
      { id: 99, windowId: 1, groupId: -1, active: true },
    ],
  });
  await settle();

  await harness.request({ type: "lens-activate", windowId: 1, view: { kind: "lens", lensId: "lens_work" } });

  assert.equal(harness.storageData.lastAction, "applied");
  assert.equal(harness.groupState.find((group) => group.id === 1).collapsed, false);
  assert.equal(harness.groupState.find((group) => group.id === 2).collapsed, true);
  assert.equal(harness.tabState.find((tab) => tab.id === 99).active, true);
  assert.equal(harness.tabState.find((tab) => tab.id === 10).active, false);
  assert.equal(harness.tabUpdates.some((entry) => entry.patch.active === true), false);
});

test("group update failures are reported without aborting remaining lens updates", async () => {
  const harness = createHarness({
    storage: { lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }])] },
    groups: [
      { id: 1, title: "Work", collapsed: true },
      { id: 2, title: "Other", collapsed: false, failUpdate: true },
    ],
    tabs: [
      { id: 10, groupId: 1, active: false },
      { id: 20, groupId: 2, active: true },
    ],
  });
  await settle();

  const result = await harness.request({ type: "lens-activate", windowId: 1, view: { kind: "lens", lensId: "lens_work" } });

  assert.equal(result.ok, true);
  assert.equal(harness.consoleErrors.length, 1);
  assert.equal(harness.storageData.lastAction, "applied_with_errors");
  assert.deepEqual(harness.storageData.updateFailures, ["Other"]);
  assert.equal(harness.groupState.find((group) => group.title === "Work").collapsed, false);
  assert.equal(harness.groupState.find((group) => group.title === "Other").collapsed, false);
});

test("lens activations are serialized across websocket and manual messages", async () => {
  const fixture = twoGroups();
  const harness = createHarness({
    ...fixture,
    deferFirstGroupUpdate: true,
    storage: { lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }], ["com.apple.focus.work"])] },
  });
  await settle();

  harness.sockets[0].onmessage({ data: JSON.stringify({ type: "focus", schemaVersion: 1, ts: 0, payload: { focus: { id: "com.apple.focus.work" } } }) });
  await waitFor(() => {
    assert.equal(harness.firstGroupUpdate.started, true);
  });

  let manualFinished = false;
  const manual = harness.request({ type: "lens-activate", windowId: 1, view: { kind: "all" } }).then(() => {
    manualFinished = true;
  });
  await settle();
  assert.equal(manualFinished, false);

  harness.firstGroupUpdate.resolve();
  await manual;

  assert.equal(manualFinished, true);
  assert.deepEqual(harness.storageData.activeView, { kind: "all" });
});

test("activation failures are reported and remain retryable", async () => {
  const harness = createHarness({
    storage: { lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }])] },
    groups: [
      { id: 1, title: "Work", collapsed: true },
      { id: 2, title: "Other", collapsed: false },
    ],
    tabs: [
      { id: 10, groupId: 1, active: false, failActivate: true },
      { id: 20, groupId: 2, active: true },
    ],
  });
  await settle();

  await harness.request({ type: "lens-activate", windowId: 1, view: { kind: "lens", lensId: "lens_work" } });
  assert.equal(harness.storageData.lastAction, "activation_failed");
  assert.deepEqual(harness.storageData.updateFailures, ["Work"]);
  assert.equal(harness.groupState.find((group) => group.title === "Work").collapsed, true);
  assert.equal(harness.groupState.find((group) => group.title === "Other").collapsed, false);

  harness.tabState.find((tab) => tab.id === 10).failActivate = false;
  await harness.request({ type: "lens-activate", windowId: 1, view: { kind: "lens", lensId: "lens_work" } });

  assert.equal(harness.storageData.lastAction, "applied");
  assert.equal(harness.groupState.find((group) => group.title === "Work").collapsed, false);
  assert.equal(harness.groupState.find((group) => group.title === "Other").collapsed, true);
});

// ── AI tab grouping ────────────────────────────────────────

function ungroupedTabs() {
  return [
    { id: 10, url: "https://a.com", title: "Alpha", groupId: -1, active: false },
    { id: 11, url: "https://b.com", title: "Beta", groupId: -1, active: false },
    { id: 12, url: "https://c.com", title: "Gamma", groupId: -1, active: false },
  ];
}

// Invokes the background runtime message handler and, when `response` is given,
// injects a matching daemon reply so the in-flight request resolves.
async function driveGrouping(harness, message, response) {
  const promise = harness.messageListeners[0](message);
  await settle();
  if (response !== undefined) {
    const sent = harness.sentMessages.find((frame) => frame.type === "groupTabs");
    assert.ok(sent, "a groupTabs frame was sent to the daemon");
    harness.sockets[0].onmessage({
      data: JSON.stringify({ type: "groupTabsResult", id: sent.id, ...response }),
    });
  }
  return promise;
}

test("AI preview maps daemon clusters back to tab ids and assigns distinct colors", async () => {
  const harness = createHarness({ storage: { aiGroupingEnabled: true }, tabs: ungroupedTabs() });
  await settle();

  const result = await driveGrouping(harness, { type: "ai-group-preview" }, {
    ok: true,
    groups: [
      { topic: "Pair", tabIndices: [0, 1] },
      { topic: "Solo", tabIndices: [2] },
    ],
  });

  const sent = harness.sentMessages.find((frame) => frame.type === "groupTabs");
  assert.equal(sent.schemaVersion, 1);
  assert.equal(sent.tabs.length, 3);
  assert.deepEqual(sent.tabs[0], { index: 0, title: "Alpha", url: "https://a.com" });

  assert.equal(result.ok, true);
  assert.equal(result.groups.length, 2);
  assert.equal(result.groups[0].topic, "Pair");
  assert.equal(result.groups[0].tabs.map((tab) => tab.id).join(","), "10,11");
  assert.equal(result.groups[1].tabs[0].title, "Gamma");
  assert.notEqual(result.groups[0].color, result.groups[1].color);
  assert.ok(["blue", "cyan", "green", "orange", "pink", "purple", "red", "yellow"].includes(result.groups[0].color));
});

test("AI preview sends only ungrouped, non-pinned web tabs", async () => {
  const harness = createHarness({
    storage: { aiGroupingEnabled: true },
    tabs: [
      { id: 10, url: "https://a.com", title: "Alpha", groupId: -1 },
      { id: 11, url: "https://b.com", title: "Beta", groupId: -1 },
      { id: 12, url: "https://c.com", title: "Pinned", groupId: -1, pinned: true },
      { id: 13, url: "about:config", title: "About", groupId: -1 },
      { id: 14, url: "https://d.com", title: "Grouped", groupId: 5 },
    ],
  });
  await settle();

  await driveGrouping(harness, { type: "ai-group-preview" }, { ok: true, groups: [{ topic: "X", tabIndices: [0, 1] }] });

  const sent = harness.sentMessages.find((frame) => frame.type === "groupTabs");
  assert.deepEqual(sent.tabs.map((tab) => tab.url), ["https://a.com", "https://b.com"]);
});

test("AI preview refuses when the feature is disabled", async () => {
  const harness = createHarness({ storage: { aiGroupingEnabled: false }, tabs: ungroupedTabs() });
  await settle();

  const result = await driveGrouping(harness, { type: "ai-group-preview" }, undefined);

  assert.equal(result.ok, false);
  assert.equal(result.error, "disabled");
  assert.equal(harness.sentMessages.filter((frame) => frame.type === "groupTabs").length, 0);
});

test("AI preview needs at least two groupable tabs", async () => {
  const harness = createHarness({
    storage: { aiGroupingEnabled: true },
    tabs: [{ id: 10, url: "https://a.com", title: "Alpha", groupId: -1 }],
  });
  await settle();

  const result = await driveGrouping(harness, { type: "ai-group-preview" }, undefined);

  assert.equal(result.ok, false);
  assert.equal(result.error, "not_enough_tabs");
  assert.equal(harness.sentMessages.filter((frame) => frame.type === "groupTabs").length, 0);
});

test("AI preview surfaces a daemon failure verbatim", async () => {
  const harness = createHarness({ storage: { aiGroupingEnabled: true }, tabs: ungroupedTabs() });
  await settle();

  const result = await driveGrouping(harness, { type: "ai-group-preview" }, {
    ok: false,
    error: "apple_intelligence_disabled",
    message: "Turn on Apple Intelligence in System Settings.",
  });

  assert.equal(result.ok, false);
  assert.equal(result.error, "apple_intelligence_disabled");
  assert.match(result.message, /Apple Intelligence/);
});

test("AI preview fails cleanly when the socket drops mid-request", async () => {
  const harness = createHarness({ storage: { aiGroupingEnabled: true }, tabs: ungroupedTabs() });
  await settle();

  const promise = harness.messageListeners[0]({ type: "ai-group-preview" });
  await settle();
  harness.sockets[0].close();
  const result = await promise;

  assert.equal(result.ok, false);
  assert.equal(result.error, "daemon_disconnected");
});

test("AI apply creates titled, colored groups via tabs.group", async () => {
  const harness = createHarness({ storage: { aiGroupingEnabled: true }, tabs: ungroupedTabs() });
  await settle();

  const groups = [
    { topic: "Work", color: "blue", tabs: [{ id: 10 }, { id: 11 }] },
    { topic: "Play", color: "green", tabs: [{ id: 12 }] },
  ];
  const result = await harness.messageListeners[0]({ type: "ai-group-apply", groups });

  assert.equal(result.ok, true);
  assert.equal(result.applied.join(","), "Work,Play");
  assert.equal(harness.groupCreations.length, 2);
  const work = harness.groupState.find((group) => group.title === "Work");
  assert.ok(work);
  assert.equal(work.color, "blue");
  assert.equal(harness.tabState.find((tab) => tab.id === 10).groupId, work.id);
  assert.equal(harness.tabState.find((tab) => tab.id === 11).groupId, work.id);
  const play = harness.groupState.find((group) => group.title === "Play");
  assert.ok(play);
  assert.equal(play.color, "green");
  assert.equal(harness.tabState.find((tab) => tab.id === 12).groupId, play.id);
});

test("AI apply refuses when the feature is disabled", async () => {
  const harness = createHarness({ storage: { aiGroupingEnabled: false }, tabs: ungroupedTabs() });
  await settle();

  const result = await harness.messageListeners[0]({
    type: "ai-group-apply",
    groups: [{ topic: "X", color: "blue", tabs: [{ id: 10 }] }],
  });

  assert.equal(result.ok, false);
  assert.equal(result.error, "disabled");
  assert.equal(harness.groupCreations.length, 0);
});

test("grouping responses are not mistaken for Apple Focus updates", async () => {
  const harness = createHarness({
    ...twoGroups(),
    storage: { lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }], ["com.apple.focus.work"])] },
  });
  await settle();

  harness.sockets[0].onmessage({
    data: JSON.stringify({ type: "groupTabsResult", id: "unknown", ok: true, groups: [] }),
  });
  await settle();
  assert.equal(harness.storageData.lastFocusSeen, undefined);
  assert.equal(harness.storageData.lastAction, undefined);

  await harness.context.handleMessage({ type: "focus", schemaVersion: 1, ts: 0, payload: { focus: { id: "com.apple.focus.work" } } });
  assert.equal(harness.storageData.lastAction, "applied");
});

test("AI preview rejects with grouping_timeout when the daemon never replies", async () => {
  const harness = createHarness({ storage: { aiGroupingEnabled: true }, tabs: ungroupedTabs() });
  await settle();

  const promise = harness.messageListeners[0]({ type: "ai-group-preview" });
  await settle();
  const entry = [...harness.timers.entries()].find(([, timer]) => timer.delay === 120000);
  assert.ok(entry, "grouping timeout timer scheduled");
  harness.runTimer(entry[0]);
  const result = await promise;

  assert.equal(result.ok, false);
  assert.equal(result.error, "grouping_timeout");
});

test("AI preview drops out-of-range and cross-group duplicate indices", async () => {
  const harness = createHarness({ storage: { aiGroupingEnabled: true }, tabs: ungroupedTabs() });
  await settle();

  const result = await driveGrouping(harness, { type: "ai-group-preview" }, {
    ok: true,
    groups: [
      { topic: "A", tabIndices: [0, 0, 99] },
      { topic: "B", tabIndices: [0, 1] },
    ],
  });

  assert.equal(result.ok, true);
  assert.equal(result.groups.length, 2);
  assert.equal(result.groups[0].tabs.map((tab) => tab.id).join(","), "10");
  assert.equal(result.groups[1].tabs.map((tab) => tab.id).join(","), "11");
});

test("AI apply skips tabs that became ungroupable after preview", async () => {
  const harness = createHarness({
    storage: { aiGroupingEnabled: true },
    tabs: [
      { id: 10, url: "https://a.com", title: "A", groupId: -1 },
      { id: 11, url: "https://b.com", title: "B", groupId: -1 },
    ],
  });
  await settle();

  harness.tabState.find((tab) => tab.id === 11).pinned = true; // pinned after preview
  const groups = [{ topic: "Work", color: "blue", tabs: [{ id: 10 }, { id: 11 }] }];
  const result = await harness.messageListeners[0]({ type: "ai-group-apply", groups });

  assert.equal(result.ok, true);
  assert.equal(harness.groupCreations.length, 1);
  assert.equal(harness.groupCreations[0].tabIds.join(","), "10");
});

test("ai-group-state reports enabled flag, groupable count, and no initial proposal", async () => {
  const harness = createHarness({
    storage: { aiGroupingEnabled: true },
    tabs: [
      { id: 10, url: "https://a.com", title: "A", groupId: -1, windowId: 3 },
      { id: 11, url: "https://b.com", title: "B", groupId: -1, windowId: 3 },
      { id: 12, url: "about:config", title: "C", groupId: -1, windowId: 3 },
    ],
  });
  await settle();

  const state = await harness.messageListeners[0]({ type: "ai-group-state", windowId: 3 });
  assert.equal(state.enabled, true);
  assert.equal(state.groupableCount, 2); // about: page excluded
  assert.equal(state.proposal, null);
});

test("preview caches the proposal per window and apply clears it", async () => {
  const harness = createHarness({
    storage: { aiGroupingEnabled: true },
    tabs: [
      { id: 10, url: "https://a.com", title: "A", groupId: -1, windowId: 5 },
      { id: 11, url: "https://b.com", title: "B", groupId: -1, windowId: 5 },
    ],
  });
  await settle();

  const preview = await driveGrouping(harness, { type: "ai-group-preview", windowId: 5 }, {
    ok: true,
    groups: [{ topic: "T", tabIndices: [0, 1] }],
  });
  assert.equal(preview.ok, true);

  // The proposal is now cached for window 5...
  const cached = await harness.messageListeners[0]({ type: "ai-group-state", windowId: 5 });
  assert.ok(cached.proposal);
  assert.equal(cached.proposal[0].topic, "T");

  // ...but not for a different window.
  const other = await harness.messageListeners[0]({ type: "ai-group-state", windowId: 9 });
  assert.equal(other.proposal, null);

  // Applying clears the cache for that window.
  const apply = await harness.messageListeners[0]({ type: "ai-group-apply", windowId: 5, groups: cached.proposal });
  assert.equal(apply.ok, true);
  const afterApply = await harness.messageListeners[0]({ type: "ai-group-state", windowId: 5 });
  assert.equal(afterApply.proposal, null);
});

test("ai-group-clear drops the cached proposal", async () => {
  const harness = createHarness({
    storage: { aiGroupingEnabled: true },
    tabs: [
      { id: 10, url: "https://a.com", title: "A", groupId: -1, windowId: 5 },
      { id: 11, url: "https://b.com", title: "B", groupId: -1, windowId: 5 },
    ],
  });
  await settle();

  await driveGrouping(harness, { type: "ai-group-preview", windowId: 5 }, {
    ok: true,
    groups: [{ topic: "T", tabIndices: [0, 1] }],
  });
  const cleared = await harness.messageListeners[0]({ type: "ai-group-clear", windowId: 5 });
  assert.equal(cleared.ok, true);

  const state = await harness.messageListeners[0]({ type: "ai-group-state", windowId: 5 });
  assert.equal(state.proposal, null);
});

test("preview targets the requested window only", async () => {
  const harness = createHarness({
    storage: { aiGroupingEnabled: true },
    tabs: [
      { id: 10, url: "https://a.com", title: "A", groupId: -1, windowId: 5 },
      { id: 11, url: "https://b.com", title: "B", groupId: -1, windowId: 5 },
      { id: 20, url: "https://c.com", title: "C", groupId: -1, windowId: 6 },
    ],
  });
  await settle();

  await driveGrouping(harness, { type: "ai-group-preview", windowId: 5 }, {
    ok: true,
    groups: [{ topic: "T", tabIndices: [0, 1] }],
  });
  const sent = harness.sentMessages.find((frame) => frame.type === "groupTabs");
  assert.deepEqual(sent.tabs.map((tab) => tab.url), ["https://a.com", "https://b.com"]);
});

test("tabsearch-list returns tabs with current window first and title fallback", async () => {
  const harness = createHarness({
    currentWindowId: 1,
    tabs: [
      { id: 10, windowId: 2, title: "GitHub", url: "https://github.com", active: false, groupId: 3 },
      { id: 20, windowId: 1, title: "Docs", url: "https://docs.example.com", active: true, pinned: true, groupId: -1 },
      { id: 30, windowId: 1, title: "", url: "https://example.com", active: false },
    ],
  });
  await settle();

  const list = await harness.request({ type: "tabsearch-list" });

  assert.deepEqual(list.map((tab) => tab.id), [20, 30, 10]);
  const docs = list.find((tab) => tab.id === 20);
  assert.equal(docs.currentWindow, true);
  assert.equal(docs.active, true);
  assert.equal(list.find((tab) => tab.id === 30).title, "https://example.com");
  assert.equal(list.find((tab) => tab.id === 10).currentWindow, false);
  assert.equal(docs.pinned, true);
  assert.equal(docs.grouped, false);
  assert.equal(list.find((tab) => tab.id === 10).grouped, true);
});

test("tabsearch-list includes Firefox tab group context", async () => {
  const harness = createHarness({
    currentWindowId: 1,
    groups: [
      { id: 7, title: "Release Train", color: "purple" },
      { id: 8, title: "Empty", color: "green" },
    ],
    tabs: [
      { id: 20, windowId: 1, title: "Issue", url: "https://tracker.example.com", active: false, groupId: 7 },
      { id: 30, windowId: 1, title: "Docs", url: "https://docs.example.com", active: true, groupId: -1 },
      { id: 40, windowId: 1, title: "Unknown", url: "https://unknown.example.com", active: false, groupId: 99 },
    ],
  });
  await settle();

  const list = await harness.request({ type: "tabsearch-list" });

  assert.deepEqual(
    list.map((tab) => ({ id: tab.id, groupTitle: tab.groupTitle, groupColor: tab.groupColor, grouped: tab.grouped })),
    [
      { id: 20, groupTitle: "Release Train", groupColor: "purple", grouped: true },
      { id: 30, groupTitle: "", groupColor: "", grouped: false },
      { id: 40, groupTitle: "", groupColor: "", grouped: true },
    ],
  );
});

test("tabsearch-activate focuses the window then activates the tab", async () => {
  const harness = createHarness({
    currentWindowId: 1,
    tabs: [
      { id: 10, windowId: 2, title: "GitHub", url: "https://github.com", active: false },
      { id: 20, windowId: 1, title: "Docs", url: "https://docs.example.com", active: true },
    ],
  });
  await settle();

  const result = await harness.request({ type: "tabsearch-activate", tabId: 10, windowId: 2 });

  assert.equal(result.ok, true);
  assert.deepEqual(harness.windowUpdates, [{ id: 2, patch: { focused: true } }]);
  assert.ok(harness.tabUpdates.some((entry) => entry.id === 10 && entry.patch.active === true));
});

test("tabsearch-close removes the tab and returns the refreshed list", async () => {
  const harness = createHarness({
    currentWindowId: 1,
    tabs: [
      { id: 20, windowId: 1, title: "Docs", url: "https://docs.example.com", active: true },
      { id: 30, windowId: 1, title: "Example", url: "https://example.com", active: false },
    ],
  });
  await settle();

  const list = await harness.request({ type: "tabsearch-close", tabId: 30 });

  assert.deepEqual(harness.removedTabs, [30]);
  assert.deepEqual(list.map((tab) => tab.id), [20]);
});

test("tabsearch-close-many removes all listed tabs and returns the refreshed list", async () => {
  const harness = createHarness({
    currentWindowId: 1,
    tabs: [
      { id: 20, windowId: 1, title: "Docs", url: "https://docs.example.com", active: true },
      { id: 30, windowId: 1, title: "Example", url: "https://example.com", active: false },
      { id: 40, windowId: 1, title: "Other", url: "https://other.example.com", active: false },
    ],
  });
  await settle();

  const list = await harness.request({ type: "tabsearch-close-many", tabIds: [30, "nope", 40] });

  assert.deepEqual(harness.removedTabs, [30, 40]);
  assert.deepEqual(list.map((tab) => tab.id), [20]);
});

test("tabsearch-recently-closed projects native tab and window sessions", async () => {
  const harness = createHarness();
  let request;
  harness.browser.sessions = {
    async getRecentlyClosed(query) {
      request = query;
      return [
        { lastModified: 12, tab: { sessionId: "tab-1", title: "Docs", url: "https://docs.example", favIconUrl: "https://docs.example/icon" } },
        { lastModified: 11, window: { sessionId: "window-1", tabs: [{}, {}] } },
        { tab: { title: "Missing session id" } },
      ];
    },
  };

  const result = await harness.request({ type: "tabsearch-recently-closed" });

  assert.deepEqual(clone(request), { maxResults: 10 });
  assert.deepEqual(clone(result), {
    ok: true,
    sessions: [
      { sessionId: "tab-1", kind: "closed-tab", title: "Docs", url: "https://docs.example", favIconUrl: "https://docs.example/icon", tabCount: 0, closedAt: 12 },
      { sessionId: "window-1", kind: "closed-window", title: "", url: "", favIconUrl: "", tabCount: 2, closedAt: 11 },
    ],
  });
});

test("tabsearch restores the selected native session and refreshes open tabs", async () => {
  const harness = createHarness({
    tabs: [{ id: 20, windowId: 1, title: "Docs", url: "https://docs.example", active: true }],
  });
  const restored = [];
  harness.browser.sessions = {
    async restore(sessionId) {
      restored.push(sessionId);
    },
  };

  const result = await harness.request({ type: "tabsearch-restore-session", sessionId: "tab-1" });

  assert.deepEqual(restored, ["tab-1"]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.list.map((tab) => tab.id), [20]);
});

test("tabsearch recently closed degrades cleanly without sessions access", async () => {
  const harness = createHarness();

  assert.deepEqual(clone(await harness.request({ type: "tabsearch-recently-closed" })), {
    ok: false,
    error: "sessions_unavailable",
    sessions: [],
  });
});

test("tabsearch-group creates a titled group and merges into an existing same-title group", async () => {
  const harness = createHarness({
    currentWindowId: 1,
    groups: [{ id: 7, windowId: 1, title: "Work", color: "purple" }],
    tabs: [
      { id: 20, windowId: 1, title: "Docs", url: "https://docs.example.com", active: true, groupId: -1 },
      { id: 30, windowId: 1, title: "Example", url: "https://example.com", active: false, groupId: -1 },
      { id: 40, windowId: 1, title: "Other", url: "https://other.example.com", active: false, groupId: -1 },
    ],
  });
  await settle();

  const created = await harness.request({ type: "tabsearch-group", tabIds: [20, 30], title: " Research ", windowId: 1 });
  assert.equal(created.ok, true);
  const research = harness.groupState.find((group) => group.title === "Research");
  assert.ok(research);
  assert.equal(research.color, "cyan");
  assert.equal(harness.tabState.find((tab) => tab.id === 20).groupId, research.id);
  assert.equal(harness.tabState.find((tab) => tab.id === 30).groupId, research.id);

  const merged = await harness.request({ type: "tabsearch-group", tabIds: [40], title: "Work", windowId: 1 });
  assert.equal(merged.ok, true);
  assert.equal(harness.groupState.filter((group) => group.title === "Work").length, 1);
  assert.equal(harness.tabState.find((tab) => tab.id === 40).groupId, 7);
});

test("tabsearch-group refuses an empty group title", async () => {
  const harness = createHarness({
    tabs: [{ id: 20, windowId: 1, title: "Docs", url: "https://docs.example.com", groupId: -1 }],
  });
  await settle();

  const result = await harness.request({ type: "tabsearch-group", tabIds: [20], title: "   ", windowId: 1 });

  assert.equal(result.ok, false);
  assert.equal(result.error, "no_title");
  assert.equal(harness.groupCreations.length, 0);
});

test("tabsearch-ungroup clears group ids and returns the refreshed list", async () => {
  const harness = createHarness({
    groups: [{ id: 7, windowId: 1, title: "Work", color: "purple" }],
    tabs: [
      { id: 20, windowId: 1, title: "Docs", url: "https://docs.example.com", active: true, groupId: 7 },
      { id: 30, windowId: 1, title: "Example", url: "https://example.com", active: false, groupId: 7 },
    ],
  });
  await settle();

  const list = await harness.request({ type: "tabsearch-ungroup", tabIds: [20, 30] });

  assert.equal(harness.tabState.find((tab) => tab.id === 20).groupId, -1);
  assert.equal(harness.tabState.find((tab) => tab.id === 30).groupId, -1);
  assert.deepEqual(list.map((tab) => tab.grouped), [false, false]);
});

test("tabsearch-move-new-window moves selected tabs into a new window", async () => {
  const harness = createHarness({
    currentWindowId: 1,
    tabs: [
      { id: 20, windowId: 1, title: "Docs", url: "https://docs.example.com", active: true },
      { id: 30, windowId: 1, title: "Example", url: "https://example.com", active: false },
    ],
  });
  await settle();

  const list = await harness.request({ type: "tabsearch-move-new-window", tabIds: [20, 30] });

  assert.equal(harness.tabState.find((tab) => tab.id === 20).windowId, 100);
  assert.equal(harness.tabState.find((tab) => tab.id === 30).windowId, 100);
  assert.deepEqual(list.map((tab) => tab.windowId), [100, 100]);
});

test("tabsearch-set-pinned toggles pinned state", async () => {
  const harness = createHarness({
    tabs: [
      { id: 20, windowId: 1, title: "Docs", url: "https://docs.example.com", active: true, pinned: false },
      { id: 30, windowId: 1, title: "Example", url: "https://example.com", active: false, pinned: false },
    ],
  });
  await settle();

  let list = await harness.request({ type: "tabsearch-set-pinned", tabIds: [20, 30], pinned: true });
  assert.deepEqual(list.map((tab) => tab.pinned), [true, true]);
  list = await harness.request({ type: "tabsearch-set-pinned", tabIds: [20], pinned: false });
  assert.equal(list.find((tab) => tab.id === 20).pinned, false);
  assert.equal(list.find((tab) => tab.id === 30).pinned, true);
});

test("tabsearch-discard marks selected tabs discarded", async () => {
  const harness = createHarness({
    tabs: [
      { id: 20, windowId: 1, title: "Docs", url: "https://docs.example.com", active: true },
      { id: 30, windowId: 1, title: "Example", url: "https://example.com", active: false },
    ],
  });
  await settle();

  await harness.request({ type: "tabsearch-discard", tabIds: [20, 30] });

  assert.equal(harness.tabState.find((tab) => tab.id === 20).discarded, true);
  assert.equal(harness.tabState.find((tab) => tab.id === 30).discarded, true);
});

test("tabsearch-history returns deduped mapped results", async () => {
  const harness = createHarness({
    history: [
      { title: "A", url: "https://a.test" },
      { title: "", url: "https://b.test" },
      { title: "Dup", url: "https://a.test" },
      { title: "NoUrl" },
      // Near-duplicate of a.test (scheme + www + trailing slash + noise param).
      { title: "A mirror", url: "http://www.a.test/?sei=xyz" },
    ],
  });

  const result = await harness.messageListeners[0]({ type: "tabsearch-history", query: "x" });

  assert.equal(result.ok, true);
  // a.test collapses to one entry (real title wins over the mirror); b.test stays.
  assert.equal(result.results.length, 2);
  assert.equal(result.results[0].title, "A");
  assert.equal(result.results[0].url, "https://a.test");
  // Title-less history returns an empty title; the client derives a label.
  assert.equal(result.results[1].title, "");
  assert.equal(result.results[1].url, "https://b.test");
  assert.equal(harness.historySearches[0].text, "x");
  assert.equal(harness.historySearches[0].maxResults, 20);
  assert.equal(harness.historySearches[0].startTime, 0);
});

test("tabsearch-history returns ok:false for blank query without calling history", async () => {
  const harness = createHarness();

  const result = await harness.messageListeners[0]({ type: "tabsearch-history", query: "  " });

  assert.equal(result.ok, false);
  assert.equal(result.results.length, 0);
  assert.equal(harness.historySearches.length, 0);
});

test("tabsearch-history returns ok:false when history api missing", async () => {
  const harness = createHarness({ noHistoryApi: true });

  const result = await harness.messageListeners[0]({ type: "tabsearch-history", query: "x" });

  assert.equal(result.ok, false);
  assert.equal(result.results.length, 0);
});

test("tabsearch-web-search calls search.query with NEW_TAB disposition", async () => {
  const harness = createHarness();

  const result = await harness.messageListeners[0]({ type: "tabsearch-web-search", query: "cats" });

  assert.equal(result.ok, true);
  assert.equal(harness.searchQueries[0].text, "cats");
  assert.equal(harness.searchQueries[0].disposition, "NEW_TAB");
});

test("tabsearch-web-search returns ok:false on blank query and when api missing/throws", async () => {
  const blankHarness = createHarness();
  const blankResult = await blankHarness.messageListeners[0]({ type: "tabsearch-web-search", query: "  " });
  assert.equal(blankResult.ok, false);
  assert.equal(blankHarness.searchQueries.length, 0);

  const missingHarness = createHarness({ noSearchApi: true });
  const missingResult = await missingHarness.messageListeners[0]({ type: "tabsearch-web-search", query: "cats" });
  assert.equal(missingResult.ok, false);

  const failingHarness = createHarness({ failSearch: true });
  const failingResult = await failingHarness.messageListeners[0]({ type: "tabsearch-web-search", query: "cats" });
  assert.equal(failingResult.ok, false);
});

test("tabsearch-open-url opens a new tab when the current tab is a real page", async () => {
  const harness = createHarness({
    tabs: [{ id: 7, windowId: 1, url: "https://real.test", active: true }],
  });

  const result = await harness.messageListeners[0]({ type: "tabsearch-open-url", url: "https://x.test" });

  assert.equal(result.ok, true);
  assert.equal(harness.tabCreations[0].url, "https://x.test");
  assert.equal(harness.tabCreations[0].active, true);
  // The real current tab is left untouched.
  assert.equal(harness.tabUpdates.some((u) => u.id === 7), false);
});

test("tabsearch-open-url reuses a blank current tab instead of stacking a new one", async () => {
  for (const blankUrl of ["about:blank", "about:newtab", "about:home"]) {
    const harness = createHarness({
      tabs: [{ id: 9, windowId: 1, url: blankUrl, active: true }],
    });

    const result = await harness.messageListeners[0]({ type: "tabsearch-open-url", url: "https://x.test" });

    assert.equal(result.ok, true, `${blankUrl} reuse ok`);
    assert.equal(harness.tabCreations.length, 0, `${blankUrl} did not create a tab`);
    assert.deepEqual(
      harness.tabUpdates.find((u) => u.id === 9),
      { id: 9, patch: { url: "https://x.test" } },
      `${blankUrl} navigated the blank tab`,
    );
  }
});

test("tabsearch-open-url returns ok:false for empty url", async () => {
  const harness = createHarness();

  const result = await harness.messageListeners[0]({ type: "tabsearch-open-url", url: "" });

  assert.equal(result.ok, false);
  assert.equal(harness.tabCreations.length, 0);
});

test("tabsearch-ai-preview clusters the selected tab subset", async () => {
  const harness = createHarness({
    storage: { aiGroupingEnabled: true },
    tabs: [
      { id: 10, url: "https://a.com", title: "Alpha", groupId: -1, windowId: 5 },
      { id: 11, url: "https://b.com", title: "Beta", groupId: -1, windowId: 5 },
      { id: 12, url: "https://c.com", title: "Gamma", groupId: -1, windowId: 5 },
    ],
  });
  await settle();

  const result = await driveGrouping(harness, { type: "tabsearch-ai-preview", windowId: 5, tabIds: [10, 12] }, {
    ok: true,
    groups: [{ topic: "Pair", tabIndices: [0, 1] }],
  });

  const sent = harness.sentMessages.find((frame) => frame.type === "groupTabs");
  assert.deepEqual(sent.tabs.map((tab) => tab.url), ["https://a.com", "https://c.com"]);
  assert.equal(result.ok, true);
  assert.equal(result.groups[0].topic, "Pair");
  assert.equal(result.groups[0].color, "blue");
  assert.equal(result.groups[0].tabs.map((tab) => tab.id).join(","), "10,12");
  assert.equal(result.groups[0].tabs.map((tab) => tab.title).join(","), "Alpha,Gamma");
});

test("tabsearch-ai-preview with no selected ids clusters all groupable tabs in the window", async () => {
  const harness = createHarness({
    storage: { aiGroupingEnabled: true },
    tabs: [
      { id: 10, url: "https://a.com", title: "Alpha", groupId: -1, windowId: 5 },
      { id: 11, url: "https://b.com", title: "Beta", groupId: -1, windowId: 5 },
      { id: 12, url: "https://c.com", title: "Other window", groupId: -1, windowId: 6 },
    ],
  });
  await settle();

  const result = await driveGrouping(harness, { type: "tabsearch-ai-preview", windowId: 5, tabIds: [] }, {
    ok: true,
    groups: [{ topic: "Pair", tabIndices: [0, 1] }],
  });

  const sent = harness.sentMessages.find((frame) => frame.type === "groupTabs");
  assert.equal(sent.tabs.map((tab) => tab.url).join(","), "https://a.com,https://b.com");
  assert.equal(result.ok, true);
  assert.equal(result.groups[0].tabs.map((tab) => tab.id).join(","), "10,11");
});

test("tabsearch-ai-preview refuses when disabled", async () => {
  const harness = createHarness({ storage: { aiGroupingEnabled: false }, tabs: ungroupedTabs() });
  await settle();

  const result = await harness.request({ type: "tabsearch-ai-preview", windowId: 1, tabIds: [10, 11] });

  assert.equal(result.ok, false);
  assert.equal(result.error, "disabled");
  assert.equal(harness.sentMessages.filter((frame) => frame.type === "groupTabs").length, 0);
});

test("tabsearch-ai-preview needs at least two selected candidates", async () => {
  const harness = createHarness({
    storage: { aiGroupingEnabled: true },
    tabs: [
      { id: 10, url: "https://a.com", title: "Alpha", groupId: -1, windowId: 5 },
      { id: 11, url: "https://b.com", title: "Pinned", groupId: -1, pinned: true, windowId: 5 },
    ],
  });
  await settle();

  const result = await harness.request({ type: "tabsearch-ai-preview", windowId: 5, tabIds: [10, 11] });

  assert.equal(result.ok, false);
  assert.equal(result.error, "not_enough_tabs");
  assert.equal(harness.sentMessages.filter((frame) => frame.type === "groupTabs").length, 0);
});

test("an imported or synced tab search shortcut rebinds the search-tabs command", async () => {
  const harness = createHarness();
  await settle();

  await harness.browser.storage.local.set({ tabSearchShortcut: { ctrl: true, alt: false, shift: true, meta: false, key: "k" } });
  await settle();

  assert.deepEqual(harness.commandUpdates, [{ name: "search-tabs", shortcut: "Ctrl+Shift+K" }]);
  // The command echo matches storage, so storage is not rewritten.
  assert.deepEqual(harness.storageData.tabSearchShortcut, { ctrl: true, alt: false, shift: true, meta: false, key: "k" });
});

test("remapping search-tabs in about:addons persists the in-page tab search shortcut", async () => {
  const harness = createHarness();
  await settle();

  for (const listener of harness.commandChangedListeners) {
    listener({ name: "search-tabs", oldShortcut: "Ctrl+S", newShortcut: "Alt+Shift+P" });
  }
  await settle();

  assert.deepEqual(harness.storageData.tabSearchShortcut, { ctrl: false, alt: true, shift: true, meta: false, key: "p" });
});

function remapSearchTabs(harness, newShortcut) {
  for (const listener of harness.commandChangedListeners) {
    listener({ name: "search-tabs", oldShortcut: "", newShortcut });
  }
}

test("binding search-tabs to the default key re-enables a cleared in-page shortcut", async () => {
  const harness = createHarness({ storage: { tabSearchShortcut: null } });
  await settle();

  remapSearchTabs(harness, "Ctrl+S");
  await settle();

  assert.deepEqual(harness.storageData.tabSearchShortcut, { ctrl: true, alt: false, shift: false, meta: false, key: "s" });
});

test("unbinding search-tabs in about:addons leaves the in-page shortcut alone", async () => {
  const shortcut = { ctrl: true, alt: false, shift: true, meta: false, key: "k" };
  const harness = createHarness({ storage: { tabSearchShortcut: shortcut } });
  await settle();

  remapSearchTabs(harness, "");
  await settle();

  assert.deepEqual(harness.storageData.tabSearchShortcut, shortcut);
});

test("an F13 about:addons binding replaces the in-page shortcut", async () => {
  const harness = createHarness();
  await settle();

  remapSearchTabs(harness, "F13");
  await settle();

  assert.deepEqual(harness.storageData.tabSearchShortcut, { ctrl: false, alt: false, shift: false, meta: false, key: "F13" });
});

test("a cleared shortcut from import or Sync resets the search-tabs command", async () => {
  const harness = createHarness({ storage: { tabSearchShortcut: { ctrl: true, alt: false, shift: true, meta: false, key: "k" } } });
  await settle();

  await harness.browser.storage.local.set({ tabSearchShortcut: null });
  await settle();

  assert.deepEqual(harness.commandResets, ["search-tabs"]);
  assert.equal(harness.storageData.tabSearchShortcut, null);
});

test("a delayed echo of the background's own command write does not undo a later clear", async () => {
  const harness = createHarness();
  await settle();
  const echoes = [];
  harness.browser.commands.update = async ({ name, shortcut }) => {
    harness.commandUpdates.push({ name, shortcut });
    echoes.push({ name, oldShortcut: "Ctrl+S", newShortcut: shortcut });
  };

  await harness.browser.storage.local.set({ tabSearchShortcut: { ctrl: true, alt: false, shift: true, meta: false, key: "k" } });
  await settle();
  await harness.browser.storage.local.set({ tabSearchShortcut: null });
  await settle();
  for (const echo of echoes) {
    for (const listener of harness.commandChangedListeners) listener(echo);
  }
  await settle();

  assert.deepEqual(harness.commandUpdates, [{ name: "search-tabs", shortcut: "Ctrl+Shift+K" }]);
  assert.equal(harness.storageData.tabSearchShortcut, null);
});

test("an imported tab search shortcut that a lens command holds leaves search-tabs unchanged", async () => {
  const harness = createHarness({ extraCommands: [{ name: "lens-1", shortcut: "Ctrl+Shift+K" }] });
  await settle();

  await harness.browser.storage.local.set({ tabSearchShortcut: { ctrl: true, alt: false, shift: true, meta: false, key: "k" } });
  await settle();

  assert.deepEqual(harness.commandUpdates, []);
});

function withheldCommandEchoes(harness) {
  const echoes = [];
  let current = "Ctrl+S";
  harness.browser.commands.getAll = async () => [{ name: "search-tabs", shortcut: current }];
  harness.browser.commands.update = async ({ name, shortcut }) => {
    harness.commandUpdates.push({ name, shortcut });
    echoes.push({ name, oldShortcut: current, newShortcut: shortcut });
    current = shortcut;
  };
  harness.browser.commands.reset = async (name) => {
    harness.commandResets.push(name);
    current = "Ctrl+S";
  };
  return () => {
    for (const echo of echoes.splice(0)) {
      for (const listener of harness.commandChangedListeners) listener(echo);
    }
  };
}

test("a late echo of an Options shortcut write does not undo a later Clear", async () => {
  const harness = createHarness();
  await settle();
  const deliverEchoes = withheldCommandEchoes(harness);

  const saved = await harness.request({ type: "tabsearch-shortcut-set", shortcut: { ctrl: true, alt: false, shift: true, meta: false, key: "k" } });
  const cleared = await harness.request({ type: "tabsearch-shortcut-set", shortcut: null });
  await settle();
  deliverEchoes();
  await settle();

  assert.deepEqual(clone(saved), { ok: true });
  assert.deepEqual(clone(cleared), { ok: true });
  assert.deepEqual(harness.commandUpdates, [{ name: "search-tabs", shortcut: "Ctrl+Shift+K" }]);
  assert.ok(harness.commandResets.includes("search-tabs"));
  assert.equal(harness.storageData.tabSearchShortcut, null);
});

test("a timely echo still counts as the background's own write when a slow queued Clear outlasts its expiry", async () => {
  const harness = createHarness();
  await settle();
  const deliverEchoes = withheldCommandEchoes(harness);
  await harness.request({ type: "tabsearch-shortcut-set", shortcut: { ctrl: true, alt: false, shift: true, meta: false, key: "k" } });
  await settle();

  let releaseClear;
  const clearGate = new Promise((resolve) => { releaseClear = resolve; });
  const realSet = harness.browser.storage.local.set;
  harness.browser.storage.local.set = async (values) => {
    if (values.tabSearchShortcut === null) await clearGate;
    return realSet(values);
  };
  const cleared = harness.request({ type: "tabsearch-shortcut-set", shortcut: null });
  await settle();
  deliverEchoes(); // Firefox delivers the echo on time, while Clear holds the queue.
  const contextDate = vm.runInContext("Date", harness.context);
  const realNow = contextDate.now;
  contextDate.now = () => realNow() + 60_000;
  try {
    releaseClear();
    await cleared;
    await settle();
  } finally {
    contextDate.now = realNow;
  }

  assert.equal(harness.storageData.tabSearchShortcut, null);
});

test("an Options shortcut whose storage write fails restores the previous browser binding", async () => {
  const harness = createHarness();
  await settle();
  const realSet = harness.browser.storage.local.set;
  harness.browser.storage.local.set = async (values) => {
    if (Object.hasOwn(values, "tabSearchShortcut")) throw new Error("storage full");
    return realSet(values);
  };

  const result = await harness.request({ type: "tabsearch-shortcut-set", shortcut: { ctrl: true, alt: false, shift: true, meta: false, key: "k" } });
  await settle();

  assert.deepEqual(clone(result), { ok: false, error: "storage" });
  assert.deepEqual(harness.commandUpdates.map((update) => update.shortcut), ["Ctrl+Shift+K", "Ctrl+S"]);
  assert.equal(Object.hasOwn(harness.storageData, "tabSearchShortcut"), false);
});

test("an Options Clear whose storage write fails leaves the browser binding alone", async () => {
  const shortcut = { ctrl: true, alt: false, shift: true, meta: false, key: "k" };
  const harness = createHarness({ storage: { tabSearchShortcut: shortcut } });
  await settle();
  harness.browser.storage.local.set = async () => { throw new Error("storage full"); };

  const result = await harness.request({ type: "tabsearch-shortcut-set", shortcut: null });
  await settle();

  assert.deepEqual(clone(result), { ok: false, error: "storage" });
  assert.deepEqual(harness.commandResets, []);
  assert.deepEqual(harness.storageData.tabSearchShortcut, shortcut);
});

test("a cleared shortcut does not reset search-tabs onto a key a lens command holds", async () => {
  const harness = createHarness({
    storage: { tabSearchShortcut: { ctrl: true, alt: false, shift: true, meta: false, key: "k" } },
    extraCommands: [{ name: "activate-lens-1", shortcut: "Ctrl+S" }],
  });
  await settle();

  const result = await harness.request({ type: "tabsearch-shortcut-set", shortcut: null });
  await settle();

  assert.deepEqual(clone(result), { ok: true, commandError: "duplicate", command: "activate-lens-1" });
  assert.deepEqual(harness.commandResets, []);
  assert.equal(harness.storageData.tabSearchShortcut, null);
});

test("a genuine about:addons remap to a key the background once wrote still persists", async () => {
  const harness = createHarness();
  await settle();
  const deliverEchoes = withheldCommandEchoes(harness);

  await harness.browser.storage.local.set({ tabSearchShortcut: { ctrl: true, alt: false, shift: true, meta: false, key: "k" } });
  await settle();
  deliverEchoes();
  await settle();
  // The user then rebinds to Alt+P and later back to Ctrl+Shift+K from another starting key.
  for (const listener of harness.commandChangedListeners) listener({ name: "search-tabs", oldShortcut: "Ctrl+Shift+K", newShortcut: "Alt+P" });
  await settle();
  for (const listener of harness.commandChangedListeners) listener({ name: "search-tabs", oldShortcut: "Alt+P", newShortcut: "Ctrl+Shift+K" });
  await settle();

  assert.deepEqual(harness.storageData.tabSearchShortcut, { ctrl: true, alt: false, shift: true, meta: false, key: "k" });
});

test("search-tabs command relays open to the active tab", async () => {
  const harness = createHarness({
    currentWindowId: 1,
    tabs: [
      { id: 20, windowId: 1, title: "Docs", url: "https://docs.example.com", active: true },
      { id: 30, windowId: 1, title: "Example", url: "https://example.com", active: false },
    ],
  });
  await settle();

  await harness.runCommand("search-tabs");
  await settle();

  assert.deepEqual(harness.tabMessages, [{ tabId: 20, message: { type: "tabsearch-open" } }]);
  assert.equal(harness.notifications.length, 0);
});

test("search-tabs command opens extension search page in a fresh tab from Firefox new-tab page", async () => {
  const harness = createHarness({
    currentWindowId: 1,
    failTabMessage: true,
    tabs: [{ id: 20, windowId: 1, title: "New Tab", url: "about:newtab", active: true }],
  });
  await settle();

  await harness.runCommand("search-tabs");
  await settle();

  // A fresh active tab lands keyboard focus in content; the blank new-tab is
  // discarded. Navigating in place would leave focus in the address bar.
  assert.deepEqual(harness.tabCreations, [
    { url: "moz-extension://tab-lens/tabsearch.html?tabsearchOpen=1", active: true },
  ]);
  assert.deepEqual(harness.removedTabs, [20]);
  assert.equal(harness.tabUpdates.some((u) => u.id === 20), false);
  assert.equal(harness.notifications.length, 0);
});

test("search-tabs command retries blank-tab cleanup after a transient removal failure", async () => {
  const harness = createHarness({
    currentWindowId: 1,
    failTabMessage: true,
    failTabRemoveAttempts: 1,
    tabs: [{ id: 20, windowId: 1, title: "New Tab", url: "about:newtab", active: true }],
  });
  await settle();

  await harness.runCommand("search-tabs");
  await settle();

  assert.equal(harness.removedTabs.length, 1);
  assert.equal(harness.removedTabs[0], 20);
  assert.equal(harness.tabState.some((tab) => tab.id === 20), false);
});

test("search-tabs command opens extension search page when the page has no content script", async () => {
  const harness = createHarness({
    currentWindowId: 1,
    failTabMessage: true,
    tabs: [{ id: 20, windowId: 1, title: "Privileged", url: "about:addons", active: true }],
  });
  await settle();

  await harness.runCommand("search-tabs");
  await settle();

  assert.deepEqual(harness.tabCreations, [
    { url: "moz-extension://tab-lens/tabsearch.html?tabsearchOpen=1", active: true },
  ]);
  assert.deepEqual(harness.removedTabs, []);
  assert.equal(harness.notifications.length, 0);
});

function chatCompletion(groups, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    async json() {
      return { choices: [{ message: { content: JSON.stringify({ groups }) } }] };
    },
    async text() {
      return "";
    },
  };
}

test("custom provider routes preview through fetch, not the daemon", async () => {
  const harness = createHarness({
    storage: {
      aiGroupingEnabled: true,
      aiProvider: { kind: "custom", baseURL: "https://api.example.com/v1", model: "m1", apiKey: "sk-1" },
    },
    tabs: [
      { id: 10, url: "https://a.com", title: "Alpha", groupId: -1 },
      { id: 11, url: "https://b.com", title: "Beta", groupId: -1 },
    ],
    fetchHandler: async () => chatCompletion([{ topic: "Pair", tabIndices: [0, 1] }]),
  });
  await settle();

  const result = await harness.messageListeners[0]({ type: "ai-group-preview", windowId: 1 });

  assert.equal(result.ok, true);
  assert.equal(result.groups[0].topic, "Pair");
  assert.equal(result.groups[0].tabs.map((tab) => tab.id).join(","), "10,11");
  // Went via fetch, never touched the daemon WS.
  assert.equal(harness.fetchCalls.length, 1);
  assert.equal(harness.sentMessages.filter((m) => m.type === "groupTabs").length, 0);
  const call = harness.fetchCalls[0];
  assert.equal(call.url, "https://api.example.com/v1/chat/completions");
  assert.equal(call.init.headers.Authorization, "Bearer sk-1");
  const body = JSON.parse(call.init.body);
  assert.equal(body.model, "m1");
  assert.equal(body.messages.length, 2);
});


test("custom provider uses the saved prompt override as the system message", async () => {
  const harness = createHarness({
    storage: {
      aiGroupingEnabled: true,
      aiProvider: { kind: "custom", baseURL: "https://api.example.com/v1", model: "m1", apiKey: "sk-1" },
      aiGroupingPrompt: "Cluster tabs and use emojis. Reply JSON only.",
    },
    tabs: [
      { id: 10, url: "https://a.com", title: "Alpha", groupId: -1 },
      { id: 11, url: "https://b.com", title: "Beta", groupId: -1 },
    ],
    fetchHandler: async () => chatCompletion([{ topic: "🧪 Lab", tabIndices: [0, 1] }]),
  });
  await settle();

  const result = await harness.messageListeners[0]({ type: "ai-group-preview", windowId: 1 });
  assert.equal(result.ok, true);
  const body = JSON.parse(harness.fetchCalls[0].init.body);
  assert.equal(body.messages[0].content, "Cluster tabs and use emojis. Reply JSON only.");
});

test("custom provider falls back to the default prompt when no override is saved", async () => {
  const harness = createHarness({
    storage: {
      aiGroupingEnabled: true,
      aiProvider: { kind: "custom", baseURL: "https://api.example.com/v1", model: "m1", apiKey: "sk-1" },
    },
    tabs: [
      { id: 10, url: "https://a.com", title: "Alpha", groupId: -1 },
      { id: 11, url: "https://b.com", title: "Beta", groupId: -1 },
    ],
    fetchHandler: async () => chatCompletion([{ topic: "Pair", tabIndices: [0, 1] }]),
  });
  await settle();

  await harness.messageListeners[0]({ type: "ai-group-preview", windowId: 1 });
  const body = JSON.parse(harness.fetchCalls[0].init.body);
  assert.match(body.messages[0].content, /You organize a user's open browser tabs/);
  assert.doesNotMatch(body.messages[0].content, /Safari/);
});

test("an over-long saved prompt is truncated to the 4000-char cap", async () => {
  const long = "x".repeat(5000);
  const harness = createHarness({
    storage: {
      aiGroupingEnabled: true,
      aiProvider: { kind: "custom", baseURL: "https://api.example.com/v1", model: "m1", apiKey: "sk-1" },
      aiGroupingPrompt: long,
    },
    tabs: [
      { id: 10, url: "https://a.com", title: "Alpha", groupId: -1 },
      { id: 11, url: "https://b.com", title: "Beta", groupId: -1 },
    ],
    fetchHandler: async () => chatCompletion([{ topic: "Pair", tabIndices: [0, 1] }]),
  });
  await settle();

  await harness.messageListeners[0]({ type: "ai-group-preview", windowId: 1 });
  const body = JSON.parse(harness.fetchCalls[0].init.body);
  assert.equal(body.messages[0].content.length, 4000);
});

test("foundation preview forwards the saved prompt override to the daemon", async () => {
  const harness = createHarness({
    storage: {
      aiGroupingEnabled: true,
      aiGroupingPrompt: "Group by top-level domain.",
    },
    tabs: [
      { id: 10, url: "https://a.com", title: "Alpha", groupId: -1 },
      { id: 11, url: "https://b.com", title: "Beta", groupId: -1 },
    ],
  });
  await settle();

  await driveGrouping(harness, { type: "ai-group-preview", windowId: 1 }, {
    ok: true,
    groups: [{ topic: "Domains", tabIndices: [0, 1] }],
  });
  const sent = harness.sentMessages.find((m) => m.type === "groupTabs");
  assert.ok(sent);
  assert.equal(sent.prompt, "Group by top-level domain.");
});

test("custom provider parses fenced JSON content", async () => {
  const harness = createHarness({
    storage: {
      aiGroupingEnabled: true,
      aiProvider: { kind: "custom", baseURL: "https://x.com/v1", model: "m", apiKey: "k" },
    },
    tabs: [
      { id: 10, url: "https://a.com", title: "A", groupId: -1 },
      { id: 11, url: "https://b.com", title: "B", groupId: -1 },
    ],
    fetchHandler: async () => ({
      ok: true,
      status: 200,
      async json() {
        return { choices: [{ message: { content: "```json\n{\"groups\":[{\"topic\":\"X\",\"tabIndices\":[0,1]}]}\n```" } }] };
      },
    }),
  });
  await settle();

  const result = await harness.messageListeners[0]({ type: "ai-group-preview", windowId: 1 });
  assert.equal(result.ok, true);
  assert.equal(result.groups[0].topic, "X");
});

test("custom provider surfaces an HTTP error", async () => {
  const harness = createHarness({
    storage: {
      aiGroupingEnabled: true,
      aiProvider: { kind: "custom", baseURL: "https://api.example.com/v1", model: "m", apiKey: "k" },
    },
    tabs: [
      { id: 10, url: "https://a.com", title: "A", groupId: -1 },
      { id: 11, url: "https://b.com", title: "B", groupId: -1 },
    ],
    fetchHandler: async () => ({ ok: false, status: 401, async json() { return {}; }, async text() { return "no"; } }),
  });
  await settle();

  const result = await harness.messageListeners[0]({ type: "ai-group-preview", windowId: 1 });
  assert.equal(result.ok, false);
  assert.equal(result.error, "cloud_http_401");
  assert.match(result.message, /API key/);
});

test("ai-group-state reports the active provider kind", async () => {
  const harness = createHarness({
    storage: {
      aiGroupingEnabled: true,
      aiProvider: { kind: "custom", baseURL: "https://x.com/v1", model: "m", apiKey: "" },
    },
    tabs: [{ id: 10, url: "https://a.com", title: "A", groupId: -1 }],
  });
  await settle();

  const state = await harness.messageListeners[0]({ type: "ai-group-state", windowId: 1 });
  assert.equal(state.providerKind, "custom");
});

test("activation preserves an ungrouped active tab while still collapsing others", async () => {
  const harness = createHarness({
    storage: { lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }])] },
    groups: [
      { id: 1, windowId: 1, title: "Work", collapsed: true },
      { id: 2, windowId: 1, title: "Other", collapsed: false },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: false },
      { id: 20, windowId: 1, groupId: 2, active: false },
      { id: 99, windowId: 1, groupId: -1, active: true },
    ],
  });
  await settle();

  await harness.request({ type: "lens-activate", windowId: 1, view: { kind: "lens", lensId: "lens_work" } });

  assert.equal(harness.storageData.lastAction, "applied");
  assert.equal(harness.tabState.find((tab) => tab.id === 99).active, true);
  assert.equal(harness.tabState.find((tab) => tab.id === 10).active, false);
  assert.equal(harness.groupState.find((group) => group.id === 1).collapsed, false);
  assert.equal(harness.groupState.find((group) => group.id === 2).collapsed, true);
});

test("concurrent AI previews for one window collapse into a single daemon request", async () => {
  const harness = createHarness({
    storage: { aiGroupingEnabled: true },
    tabs: [
      { id: 10, url: "https://a.com", title: "Alpha", groupId: -1, windowId: 7 },
      { id: 11, url: "https://b.com", title: "Beta", groupId: -1, windowId: 7 },
    ],
  });
  await settle();

  const first = harness.messageListeners[0]({ type: "ai-group-preview", windowId: 7 });
  const second = harness.messageListeners[0]({ type: "ai-group-preview", windowId: 7 });
  await settle();

  const frames = harness.sentMessages.filter((frame) => frame.type === "groupTabs");
  assert.equal(frames.length, 1, "duplicate previews share one in-flight daemon request");

  harness.sockets[0].onmessage({
    data: JSON.stringify({ type: "groupTabsResult", id: frames[0].id, ok: true, groups: [{ topic: "T", tabIndices: [0, 1] }] }),
  });
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(r1.ok, true);
  assert.equal(r2, r1, "both callers resolve to the same proposal object");
  assert.equal(r1.groups[0].topic, "T");

  // The in-flight slot frees once the request settles, so a later preview re-runs.
  const third = harness.messageListeners[0]({ type: "ai-group-preview", windowId: 7 });
  await settle();
  const frames2 = harness.sentMessages.filter((frame) => frame.type === "groupTabs");
  assert.equal(frames2.length, 2, "a later preview opens a fresh request once the slot clears");
  harness.sockets[0].onmessage({
    data: JSON.stringify({ type: "groupTabsResult", id: frames2[1].id, ok: true, groups: [{ topic: "T2", tabIndices: [0, 1] }] }),
  });
  const r3 = await third;
  assert.equal(r3.ok, true);
  assert.equal(r3.groups[0].topic, "T2");
});

test("lens diagnostics keep the full collapsed-group list", async () => {
  const groups = [{ id: 1, windowId: 1, title: "Work", collapsed: true }];
  const tabs = [{ id: 100, windowId: 1, groupId: 1, active: false }];
  for (let i = 2; i <= 30; i += 1) {
    groups.push({ id: i, windowId: 1, title: `G${i}`, collapsed: false });
    tabs.push({ id: 100 + i, windowId: 1, groupId: i, active: false });
  }
  const harness = createHarness({
    storage: { lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }])] },
    groups,
    tabs,
  });
  await settle();

  await harness.request({ type: "lens-activate", windowId: 1, view: { kind: "lens", lensId: "lens_work" } });

  assert.equal(harness.storageData.lastAction, "applied");
  assert.equal(harness.notifications.length, 0);
  assert.equal(harness.storageData.collapsedGroups.length, 29);
  assert.ok(harness.storageData.collapsedGroups.includes("G30"));
});

test("a glob selector expands every tab group whose title matches", async () => {
  const harness = createHarness({
    storage: { lenses: [lens("lens_work", "Work", [{ type: "glob", value: "Work*" }])] },
    groups: [
      { id: 1, windowId: 1, title: "Work — JIRA", collapsed: true },
      { id: 2, windowId: 1, title: "Workspace", collapsed: true },
      { id: 3, windowId: 1, title: "Personal", collapsed: false },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: false },
      { id: 20, windowId: 1, groupId: 2, active: false },
      { id: 30, windowId: 1, groupId: 3, active: false },
    ],
  });
  await settle();

  await harness.request({ type: "lens-activate", windowId: 1, view: { kind: "lens", lensId: "lens_work" } });

  assert.equal(harness.storageData.lastAction, "applied");
  assert.equal(harness.groupState.find((g) => g.id === 1).collapsed, false);
  assert.equal(harness.groupState.find((g) => g.id === 2).collapsed, false);
  assert.equal(harness.groupState.find((g) => g.id === 3).collapsed, true);
  assert.deepEqual([...harness.storageData.expandedGroups].sort(), ["Work — JIRA", "Workspace"]);
});

test("? glob selectors combine with exact title selectors", async () => {
  const harness = createHarness({
    storage: { lenses: [lens("lens_docs", "Docs", [{ type: "title", value: "Exact" }, { type: "glob", value: "Doc?" }])] },
    groups: [
      { id: 1, windowId: 1, title: "Exact", collapsed: true },
      { id: 2, windowId: 1, title: "Docs", collapsed: true },
      { id: 3, windowId: 1, title: "Doc", collapsed: false },
      { id: 4, windowId: 1, title: "Other", collapsed: false },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: false },
      { id: 20, windowId: 1, groupId: 2, active: false },
      { id: 30, windowId: 1, groupId: 3, active: false },
      { id: 40, windowId: 1, groupId: 4, active: false },
    ],
  });
  await settle();

  await harness.request({ type: "lens-activate", windowId: 1, view: { kind: "lens", lensId: "lens_docs" } });

  assert.equal(harness.groupState.find((g) => g.id === 1).collapsed, false);
  assert.equal(harness.groupState.find((g) => g.id === 2).collapsed, false);
  assert.equal(harness.groupState.find((g) => g.id === 3).collapsed, true);
  assert.equal(harness.groupState.find((g) => g.id === 4).collapsed, true);
});

test("AI apply merges into an existing same-named group instead of duplicating", async () => {
  const harness = createHarness({
    storage: { aiGroupingEnabled: true },
    groups: [{ id: 5, windowId: 1, title: "Research", collapsed: false }],
    tabs: [
      { id: 1, windowId: 1, groupId: 5, url: "https://r0.com", title: "R0" }, // existing member
      { id: 10, windowId: 1, url: "https://a.com", title: "A", groupId: -1 },
      { id: 11, windowId: 1, url: "https://b.com", title: "B", groupId: -1 },
    ],
  });
  await settle();

  const groups = [
    { topic: "Research", color: "blue", tabs: [{ id: 10 }] },
    { topic: "News", color: "green", tabs: [{ id: 11 }] },
  ];
  const result = await harness.messageListeners[0]({ type: "ai-group-apply", windowId: 1, groups });

  assert.equal(result.ok, true);
  // Tab 10 joined the existing Research group (id 5), not a fresh duplicate.
  assert.equal(harness.tabState.find((t) => t.id === 10).groupId, 5);
  assert.equal(harness.groupState.filter((g) => g.title === "Research").length, 1);
  // News is a brand-new group.
  const news = harness.groupState.find((g) => g.title === "News");
  assert.ok(news);
  assert.equal(harness.tabState.find((t) => t.id === 11).groupId, news.id);
});

test("AI apply pins new group topics to the active lens when opted in", async () => {
  const harness = createHarness({
    storage: {
      aiGroupingEnabled: true,
      aiPinToFocus: true,
      activeView: { kind: "lens", lensId: "lens_work" },
      lenses: [lens("lens_work", "Work", [{ type: "title", value: "Existing" }])],
    },
    tabs: [
      { id: 10, windowId: 1, url: "https://a.com", title: "A", groupId: -1 },
      { id: 11, windowId: 1, url: "https://b.com", title: "B", groupId: -1 },
    ],
  });
  await settle();

  const groups = [{ topic: "Work Docs", color: "blue", tabs: [{ id: 10 }, { id: 11 }] }];
  const result = await harness.messageListeners[0]({ type: "ai-group-apply", windowId: 1, groups });

  assert.equal(result.ok, true);
  assert.deepEqual(harness.storageData.lenses[0].groupSelectors, [
    { type: "title", value: "Existing" },
    { type: "title", value: "Work Docs" },
  ]);
});

test("AI apply leaves lenses untouched when pinning is off", async () => {
  const harness = createHarness({
    storage: {
      aiGroupingEnabled: true,
      activeView: { kind: "lens", lensId: "lens_work" },
      lenses: [lens("lens_work", "Work", [{ type: "title", value: "Existing" }])],
    },
    tabs: [
      { id: 10, windowId: 1, url: "https://a.com", title: "A", groupId: -1 },
      { id: 11, windowId: 1, url: "https://b.com", title: "B", groupId: -1 },
    ],
  });
  await settle();

  await harness.messageListeners[0]({ type: "ai-group-apply", windowId: 1, groups: [{ topic: "Work Docs", color: "blue", tabs: [{ id: 10 }, { id: 11 }] }] });
  assert.deepEqual(harness.storageData.lenses[0].groupSelectors, [{ type: "title", value: "Existing" }]);
});

test("ai-group-state reports pin preference and the active lens name", async () => {
  const harness = createHarness({
    storage: {
      aiGroupingEnabled: true,
      aiPinToFocus: true,
      activeView: { kind: "lens", lensId: "lens_work" },
      lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }])],
    },
    tabs: [{ id: 10, url: "https://a.com", title: "A", groupId: -1, windowId: 1 }],
  });
  await settle();

  const state = await harness.messageListeners[0]({ type: "ai-group-state", windowId: 1 });
  assert.equal(state.pinToFocus, true);
  assert.equal(state.activeFocus, "Work");
});

test("tabsearch-move joins the target group and ungroups when dropped outside one", async () => {
  const harness = createHarness({
    storage: {},
    groups: [{ id: 9, windowId: 1, title: "G", color: "blue", collapsed: false }],
    tabs: [
      { id: 1, windowId: 1, index: 0, url: "https://a.com", title: "A", active: true },
      { id: 2, windowId: 1, index: 1, url: "https://b.com", title: "B", groupId: 9 },
      { id: 3, windowId: 1, index: 2, url: "https://c.com", title: "C", groupId: 9 },
    ],
  });
  await settle();

  // Drop the ungrouped tab 1 between the two members of group 9 -> joins it.
  await harness.messageListeners[0]({ type: "tabsearch-move", tabIds: [1], windowId: 1, anchorId: 2, placeAfter: true, groupId: 9 });
  assert.equal(harness.tabState.find((tab) => tab.id === 1).groupId, 9);

  // Drop the grouped tab 3 before the ungrouped tab 1 -> leaves the group.
  await harness.messageListeners[0]({ type: "tabsearch-move", tabIds: [3], windowId: 1, anchorId: 1, placeAfter: false, groupId: -1 });
  assert.equal(harness.tabState.find((tab) => tab.id === 3).groupId, -1);
});

function autoGroupHarness(overrides = {}) {
  return createHarness({
    storage: {
      aiGroupingEnabled: true,
      aiAutoGroup: true,
      aiProvider: { kind: "custom", baseURL: "https://api.example.com/v1", model: "m1", apiKey: "sk-1" },
      ...(overrides.storage || {}),
    },
    tabs: overrides.tabs || [
      { id: 10, windowId: 1, url: "https://a.com", title: "Alpha", groupId: -1 },
      { id: 11, windowId: 1, url: "https://b.com", title: "Beta", groupId: -1 },
    ],
    fetchHandler: overrides.fetchHandler || (async () => chatCompletion([{ topic: "Work", tabIndices: [0, 1] }])),
  });
}

function findDebounceTimer(harness) {
  return [...harness.timers.entries()].find(([, timer]) => timer.delay === 5000);
}

test("auto-group: a tab event triggers a silent grouping", async () => {
  const harness = autoGroupHarness({
    storage: {
      activeView: { kind: "lens", lensId: "lens_work" },
      lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }])],
    },
  });
  await settle();
  await harness.context.setFocusBadge({ text: "W", color: "#00C853", title: "Tabloupe: Work" });

  await harness.fireTabCreated({ windowId: 1 });
  const entry = findDebounceTimer(harness);
  assert.ok(entry, "debounce timer scheduled");
  harness.runTimer(entry[0]);
  await waitFor(() => assert.ok(harness.groupCreations.length >= 1));

  assert.equal(harness.notifications.length, 0);
  assert.equal(harness.browserActionState.badgeText, "W");
  assert.deepEqual(harness.storageData.lenses[0].groupSelectors, [{ type: "title", value: "Work" }]);
  assert.ok(!harness.storageData.lastError);
});

test("auto-group: debounce coalesces rapid events", async () => {
  const harness = autoGroupHarness();
  await settle();

  await harness.fireTabUpdated(10, { status: "complete" }, { windowId: 1 });
  await harness.fireTabUpdated(11, { status: "complete" }, { windowId: 1 });
  assert.equal([...harness.timers.values()].filter((timer) => timer.delay === 5000).length, 1);
  const entry = findDebounceTimer(harness);
  harness.runTimer(entry[0]);
  await waitFor(() => assert.equal(harness.groupCreations.length >= 1, true));

  assert.equal([...harness.timers.values()].filter((timer) => timer.delay === 5000).length, 0);
});

test("auto-group: cooldown blocks an immediate re-run", async () => {
  const harness = autoGroupHarness();
  await settle();

  await harness.fireTabCreated({ windowId: 1 });
  let entry = findDebounceTimer(harness);
  assert.ok(entry, "initial debounce timer scheduled");
  harness.runTimer(entry[0]);
  await waitFor(() => assert.ok(harness.groupCreations.length >= 1));
  const count = harness.groupCreations.length;

  await harness.fireTabCreated({ windowId: 1 });
  entry = findDebounceTimer(harness);
  assert.ok(entry, "second debounce timer scheduled");
  harness.runTimer(entry[0]);
  await settle();

  assert.equal(harness.groupCreations.length, count);
});

test("auto-group: disabled means no scheduling", async () => {
  const harness = autoGroupHarness({ storage: { aiAutoGroup: false } });
  await settle();

  await harness.fireTabCreated({ windowId: 1 });

  assert.equal(findDebounceTimer(harness), undefined);
  assert.equal(harness.groupCreations.length, 0);
});

test("auto-group: fewer than two groupable tabs is a silent no-op", async () => {
  const harness = autoGroupHarness({
    tabs: [{ id: 10, url: "https://a.com", title: "A", groupId: -1 }],
  });
  await settle();

  await harness.fireTabCreated({ windowId: 1 });
  const entry = findDebounceTimer(harness);
  if (entry) {
    harness.runTimer(entry[0]);
  }
  await settle();

  assert.equal(harness.groupCreations.length, 0);
  assert.ok(!harness.storageData.lastError);
});

test("auto-group: provider failure is silent, with no groups and no notification", async () => {
  const harness = autoGroupHarness({
    fetchHandler: async () => ({
      ok: false,
      status: 401,
      async json() { return {}; },
      async text() { return "no"; },
    }),
  });
  await settle();

  await harness.fireTabCreated({ windowId: 1 });
  const entry = findDebounceTimer(harness);
  assert.ok(entry, "debounce timer scheduled");
  harness.runTimer(entry[0]);
  await waitFor(() => assert.equal(harness.fetchCalls.length, 1));

  assert.equal(harness.groupCreations.length, 0);
  assert.equal(harness.notifications.length, 0);
  assert.ok(!harness.storageData.lastError);
  assert.equal(harness.browserActionState.badgeText, "");
});

test("auto-group: flipping the storage flag on schedules a run", async () => {
  const harness = autoGroupHarness({ storage: { aiAutoGroup: false } });
  await settle();

  await harness.browser.storage.local.set({ aiAutoGroup: true });
  await settle();
  const entry = findDebounceTimer(harness);
  assert.ok(entry, "debounce timer scheduled");
  harness.runTimer(entry[0]);
  await waitFor(() => assert.ok(harness.groupCreations.length >= 1));
});

test("auto-group: a second run is single-flighted while the first is still computing (compute outlives cooldown)", async () => {
  // The cooldown alone can't serialize runs because on-device clustering can
  // outlive AUTO_GROUP_COOLDOWN_MS. Hold the first compute open, expire the
  // cooldown, and fire another event: the in-flight guard must block run #2.
  let releaseFetch;
  const gate = new Promise((resolve) => { releaseFetch = resolve; });
  let fetchCount = 0;
  const harness = autoGroupHarness({
    fetchHandler: async () => {
      fetchCount += 1;
      await gate;
      return chatCompletion([{ topic: "Work", tabIndices: [0, 1] }]);
    },
  });
  await settle();

  await harness.fireTabCreated({ windowId: 1 });
  harness.runTimer(findDebounceTimer(harness)[0]);
  await settle();
  assert.equal(fetchCount, 1, "first run is computing");

  // Expire the 30s cooldown while run #1 is still blocked on fetch.
  const cooldown = [...harness.timers.entries()].find(([, timer]) => timer.delay === 30000);
  assert.ok(cooldown, "cooldown timer exists");
  harness.runTimer(cooldown[0]);

  await harness.fireTabUpdated(11, { status: "complete" }, { windowId: 1 });
  const second = findDebounceTimer(harness);
  assert.ok(second, "second debounce timer scheduled");
  harness.runTimer(second[0]);
  await settle();
  assert.equal(fetchCount, 1, "in-flight guard blocked the second clustering pass");

  releaseFetch();
  await waitFor(() => assert.ok(harness.groupCreations.length >= 1));
  assert.ok(!harness.storageData.lastError, "no spurious no_groups error");
});

test("auto-group: tabs grouped out from under a run do not surface a no_groups error", async () => {
  let harness;
  harness = autoGroupHarness({
    fetchHandler: async () => {
      // Simulate the candidate tabs becoming grouped between compute and the
      // commit re-validation (e.g. a concurrent grouping won the race).
      for (const tab of harness.tabState) {
        tab.groupId = 99;
      }
      return chatCompletion([{ topic: "Work", tabIndices: [0, 1] }]);
    },
  });
  await settle();

  await harness.fireTabCreated({ windowId: 1 });
  harness.runTimer(findDebounceTimer(harness)[0]);
  await settle();

  assert.equal(harness.groupCreations.length, 0, "nothing grouped — tabs were already taken");
  assert.ok(!harness.storageData.lastError, "benign empty re-validation is silent in auto mode");
});

test("lens-link-focus moves a Focus id exclusively to the target lens", async () => {
  const harness = createHarness({
    storage: {
      lenses: [
        lens("lens_a", "A", [{ type: "title", value: "A" }], ["com.apple.focus.work"]),
        lens("lens_b", "B", [{ type: "title", value: "B" }]),
      ],
    },
  });
  await settle();

  const result = await harness.request({ type: "lens-link-focus", lensId: "lens_b", focusId: "com.apple.focus.work" });

  assert.equal(result.ok, true);
  const a = harness.storageData.lenses.find((entry) => entry.id === "lens_a");
  const b = harness.storageData.lenses.find((entry) => entry.id === "lens_b");
  assert.deepEqual(a.triggers.appleFocusIds, []);
  assert.deepEqual(b.triggers.appleFocusIds, ["com.apple.focus.work"]);
});

test("lens-link-focus with no lensId unlinks the Focus id everywhere", async () => {
  const harness = createHarness({
    storage: {
      lenses: [lens("lens_a", "A", [{ type: "title", value: "A" }], ["com.apple.focus.work"])],
    },
  });
  await settle();

  const result = await harness.request({ type: "lens-link-focus", focusId: "com.apple.focus.work" });

  assert.equal(result.ok, true);
  assert.deepEqual(harness.storageData.lenses[0].triggers.appleFocusIds, []);
});

test("lens-reorder reorders the lenses array", async () => {
  const harness = createHarness({
    storage: {
      lenses: [
        lens("lens_a", "A", [{ type: "title", value: "A" }]),
        lens("lens_b", "B", [{ type: "title", value: "B" }]),
        lens("lens_c", "C", [{ type: "title", value: "C" }]),
      ],
    },
  });
  await settle();

  const result = await harness.request({ type: "lens-reorder", orderedIds: ["lens_c", "lens_a", "lens_b"] });

  assert.equal(result.ok, true);
  assert.deepEqual(harness.storageData.lenses.map((entry) => entry.id), ["lens_c", "lens_a", "lens_b"]);
});

test("scheduled lenses activate from the alarm tick", async () => {
  const harness = createHarness({
    storage: {
      lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }])],
      lensSchedules: [{ lensId: "lens_work", enabled: true, days: [1], start: "09:00", end: "17:00" }],
    },
    groups: [
      { id: 1, windowId: 1, title: "Work", collapsed: true },
      { id: 2, windowId: 1, title: "Other", collapsed: false },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: false },
      { id: 20, windowId: 1, groupId: 2, active: true },
    ],
  });
  await settle();

  await harness.context.handleScheduleTick(new Date("2026-06-29T10:00:00"));

  assert.equal(harness.storageData.lastActivation.trigger, "schedule");
  assert.equal(harness.groupState.find((group) => group.title === "Work").collapsed, false);
  assert.equal(harness.groupState.find((group) => group.title === "Other").collapsed, true);
});

test("window profile overrides automation per window", async () => {
  const harness = createHarness({
    storage: {
      lenses: [
        lens("lens_work", "Work", [{ type: "title", value: "Work" }], ["com.apple.focus.work"]),
        lens("lens_personal", "Personal", [{ type: "title", value: "Personal" }]),
      ],
    },
    groups: [
      { id: 1, windowId: 1, title: "Work", collapsed: true },
      { id: 2, windowId: 1, title: "Personal", collapsed: false },
      { id: 3, windowId: 2, title: "Work", collapsed: false },
      { id: 4, windowId: 2, title: "Personal", collapsed: true },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: false },
      { id: 20, windowId: 1, groupId: 2, active: true },
      { id: 30, windowId: 2, groupId: 3, active: true },
      { id: 40, windowId: 2, groupId: 4, active: false },
    ],
  });
  await settle();

  await harness.request({ type: "window-profile-set", windowId: 2, profile: { kind: "lens", lensId: "lens_personal" } });
  await harness.context.handleMessage({ type: "focus", payload: { focus: { id: "com.apple.focus.work" } } });

  assert.equal(harness.groupState.find((group) => group.id === 1).collapsed, false);
  assert.equal(harness.groupState.find((group) => group.id === 2).collapsed, true);
  assert.equal(harness.groupState.find((group) => group.id === 3).collapsed, true);
  assert.equal(harness.groupState.find((group) => group.id === 4).collapsed, false);
});

test("switching persisted views records a session history entry", async () => {
  const harness = createHarness({
    storage: {
      activeView: { kind: "lens", lensId: "lens_work" },
      lastActivation: { trigger: "manual", at: 1000 },
      expandedGroups: ["Work"],
      collapsedGroups: ["Other"],
      lenses: [
        lens("lens_work", "Work", [{ type: "title", value: "Work" }]),
        lens("lens_other", "Other", [{ type: "title", value: "Other" }]),
      ],
    },
    groups: [
      { id: 1, windowId: 1, title: "Work", collapsed: false },
      { id: 2, windowId: 1, title: "Other", collapsed: true },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: true },
      { id: 20, windowId: 1, groupId: 2, active: false },
    ],
  });
  await settle();

  await harness.request({ type: "lens-activate", windowId: 1, view: { kind: "lens", lensId: "lens_other" } });

  assert.equal(harness.storageData.focusSessionHistory.length, 1);
  assert.deepEqual(harness.storageData.focusSessionHistory[0].view, { kind: "lens", lensId: "lens_work" });
  assert.deepEqual(harness.storageData.focusSessionHistory[0].expandedGroups, ["Work"]);
  assert.deepEqual(harness.storageData.focusSessionHistory[0].collapsedGroups, ["Other"]);
});

// ── Regression: security/robustness fixes ─────────────────────────────

function scheduledHarness(storageOverrides = {}) {
  return createHarness({
    storage: {
      lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }])],
      lensSchedules: [{ lensId: "lens_work", enabled: true, days: [1], start: "09:00", end: "17:00" }],
      ...storageOverrides,
    },
    groups: [
      { id: 1, windowId: 1, title: "Work", collapsed: true },
      { id: 2, windowId: 1, title: "Other", collapsed: false },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: false },
      { id: 20, windowId: 1, groupId: 2, active: true },
    ],
  });
}

test("schedule tick is edge-triggered: no-op when a view was activated inside the current window", async () => {
  const harness = scheduledHarness({
    lastActivation: { trigger: "manual", at: new Date("2026-06-29T09:30:00").getTime() },
  });
  await settle();

  await harness.context.handleScheduleTick(new Date("2026-06-29T10:00:00"));

  // lastActivation.at is after the 09:00 window start, so the tick must not re-activate.
  assert.equal(harness.storageData.lastActivation.trigger, "manual");
  assert.equal(harness.groupState.find((group) => group.title === "Work").collapsed, true);
  assert.equal(harness.groupState.find((group) => group.title === "Other").collapsed, false);
});

test("schedule tick activates when the last activation predates the window start", async () => {
  const harness = scheduledHarness({
    lastActivation: { trigger: "manual", at: new Date("2026-06-28T10:00:00").getTime() },
  });
  await settle();

  await harness.context.handleScheduleTick(new Date("2026-06-29T10:00:00"));

  assert.equal(harness.storageData.lastActivation.trigger, "schedule");
  assert.equal(harness.groupState.find((group) => group.title === "Work").collapsed, false);
  assert.equal(harness.groupState.find((group) => group.title === "Other").collapsed, true);
});

test("overnight schedule tick is a no-op when the window opened before the last activation", async () => {
  const harness = createHarness({
    storage: {
      lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }])],
      lensSchedules: [{ lensId: "lens_work", enabled: true, days: [], start: "22:00", end: "06:00" }],
      lastActivation: { trigger: "manual", at: new Date("2026-06-29T23:00:00").getTime() },
    },
    groups: [
      { id: 1, windowId: 1, title: "Work", collapsed: true },
      { id: 2, windowId: 1, title: "Other", collapsed: false },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: false },
      { id: 20, windowId: 1, groupId: 2, active: true },
    ],
  });
  await settle();

  // Window opened at 22:00 yesterday; the 23:00 manual activation is inside it.
  await harness.context.handleScheduleTick(new Date("2026-06-30T01:00:00"));

  assert.equal(harness.storageData.lastActivation.trigger, "manual");
  assert.equal(harness.groupState.find((group) => group.title === "Work").collapsed, true);
  assert.equal(harness.groupState.find((group) => group.title === "Other").collapsed, false);
});

test("no schedule alarm is created when there are no schedules", async () => {
  const harness = createHarness();
  await settle();

  assert.ok(!harness.alarms.some((alarm) => alarm.name === "lens-schedule-tick"));
  assert.ok(harness.clearedAlarms.includes("lens-schedule-tick"));
});

test("an enabled schedule creates the minute-tick alarm at startup", async () => {
  const harness = createHarness({
    storage: { lensSchedules: [{ lensId: "lens_work", enabled: true, days: [1], start: "09:00", end: "17:00" }] },
  });
  await settle();

  const created = harness.alarms.find((alarm) => alarm.name === "lens-schedule-tick");
  assert.ok(created, "schedule alarm created");
  assert.equal(created.config.periodInMinutes, 1);
});

test("writing an enabled schedule after startup creates the alarm via onChanged", async () => {
  const harness = createHarness();
  await settle();
  assert.ok(!harness.alarms.some((alarm) => alarm.name === "lens-schedule-tick"));

  await harness.browser.storage.local.set({
    lensSchedules: [{ lensId: "lens_work", enabled: true, days: [1], start: "09:00", end: "17:00" }],
  });
  await settle();

  assert.ok(harness.alarms.some((alarm) => alarm.name === "lens-schedule-tick"));
});

test("focus-off fallback fires after event-page restart using the persisted apple focus id", async () => {
  const harness = createHarness({
    storage: {
      lastAppliedAppleFocusId: "com.apple.focus.work",
      activeView: { kind: "lens", lensId: "lens_work" },
      lastActivation: { trigger: "appleFocus", triggerId: "com.apple.focus.work", at: 1000 },
      lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }], ["com.apple.focus.work"])],
    },
    groups: [
      { id: 1, windowId: 1, title: "Work", collapsed: false },
      { id: 2, windowId: 1, title: "Other", collapsed: true },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: true },
      { id: 20, windowId: 1, groupId: 2, active: false },
    ],
  });
  await settle();

  // Fresh page after suspension: only storage survives. A focus-off frame must
  // still apply the automation fallback and clear the persisted key.
  await harness.context.handleMessage({ type: "focus", payload: { focus: null } });

  assert.deepEqual(harness.storageData.activeView, { kind: "all" });
  assert.equal(harness.storageData.lastAppliedAppleFocusId, null);
  assert.ok(harness.groupState.every((group) => group.collapsed === false));
});

test("same-id focus replay after restart is ignored when the last activation was manual", async () => {
  const harness = createHarness({
    storage: {
      lastAppliedAppleFocusId: "com.apple.focus.work",
      activeView: { kind: "lens", lensId: "lens_other" },
      lastActivation: { trigger: "manual", at: 2000 },
      lenses: [
        lens("lens_work", "Work", [{ type: "title", value: "Work" }], ["com.apple.focus.work"]),
        lens("lens_other", "Other", [{ type: "title", value: "Other" }]),
      ],
    },
    groups: [
      { id: 1, windowId: 1, title: "Work", collapsed: true },
      { id: 2, windowId: 1, title: "Other", collapsed: false },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: false },
      { id: 20, windowId: 1, groupId: 2, active: true },
    ],
  });
  await settle();

  await harness.context.handleMessage({ type: "focus", payload: { focus: { id: "com.apple.focus.work" } } });

  assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_other" });
});

test("grouping prompt uses host only for titleless tabs and never leaks URL secrets", () => {
  const harness = createHarness();
  const prompt = harness.context.buildGroupingPrompt([
    { index: 0, url: "https://app.example.com/reset?token=SECRET123", title: "" },
  ]);

  assert.match(prompt, /app\.example\.com/);
  assert.ok(!prompt.includes("SECRET123"), "the query-string token must not reach the prompt");
});

test("grouping prompt collapses whitespace and truncates long titles", () => {
  const harness = createHarness();
  const prompt = harness.context.buildGroupingPrompt([
    { index: 0, url: "https://x.example/", title: "Hello\n\tWorld\t Foo" },
    { index: 1, url: "https://y.example/", title: "A".repeat(250) },
  ]);

  assert.ok(prompt.includes("Hello World Foo"));
  assert.ok(!prompt.includes("Hello\n"));
  assert.ok(prompt.includes("A".repeat(200)));
  assert.ok(!prompt.includes("A".repeat(201)), "titles are capped at 200 chars");
});

test("partial AI apply still pins the successful topic and clears the cached proposal", async () => {
  const harness = createHarness({
    storage: {
      aiGroupingEnabled: true,
      aiPinToFocus: true,
      activeView: { kind: "lens", lensId: "lens_work" },
      lenses: [lens("lens_work", "Work", [{ type: "title", value: "Existing" }])],
    },
    tabs: [
      { id: 10, windowId: 1, url: "https://a.com", title: "A", groupId: -1 },
      { id: 20, windowId: 1, url: "https://b.com", title: "B", groupId: -1 },
    ],
    groupFailTabIds: [20],
  });
  await settle();

  // Seed a cached proposal for window 1 via a preview.
  const preview = await driveGrouping(harness, { type: "ai-group-preview", windowId: 1 }, {
    ok: true,
    groups: [
      { topic: "Work Docs", tabIndices: [0] },
      { topic: "Play", tabIndices: [1] },
    ],
  });
  assert.equal(preview.ok, true);
  const cached = await harness.messageListeners[0]({ type: "ai-group-state", windowId: 1 });
  assert.ok(cached.proposal, "proposal cached before apply");

  // The second group's tab fails to group, so the overall apply fails.
  const result = await harness.messageListeners[0]({ type: "ai-group-apply", windowId: 1, groups: preview.groups });

  assert.equal(result.ok, false);
  assert.equal(result.applied.join(","), "Work Docs");
  assert.equal(result.failures.join(","), "Play");
  // The successful topic is still pinned to the active lens...
  assert.deepEqual(harness.storageData.lenses[0].groupSelectors, [
    { type: "title", value: "Existing" },
    { type: "title", value: "Work Docs" },
  ]);
  // ...and the now-stale cached proposal is cleared despite ok:false.
  const afterApply = await harness.messageListeners[0]({ type: "ai-group-state", windowId: 1 });
  assert.equal(afterApply.proposal, null);
});

test("a focus frame with a __proto__ id pollutes neither seen ids nor Object.prototype", async () => {
  const harness = createHarness();
  await settle();

  await harness.context.handleMessage({ type: "focus", payload: { focus: { id: "__proto__", name: "Evil" } } });

  assert.equal(harness.storageData.seenFocusIds, undefined);
  assert.equal(harness.storageData.focusCatalog, undefined);
  assert.equal(({}).name, undefined);
});

test("a focusCatalog frame with a __proto__ entry id is skipped", async () => {
  const harness = createHarness();
  await settle();

  await harness.context.handleMessage({
    type: "focusCatalog",
    payload: { entries: { "__proto__": { name: "Evil", icon: "x", color: "#ffffff" } } },
  });

  assert.equal(harness.storageData.focusCatalog, undefined);
  assert.equal(({}).name, undefined);
});

test("window profile overrides survive suspension via storage.session", async () => {
  const shared = {};
  const harness1 = createHarness({ sessionData: shared });
  await settle();

  const set = await harness1.request({ type: "window-profile-set", windowId: 1, profile: { kind: "none" } });
  assert.equal(set.ok, true);
  await settle();

  // The override is mirrored into storage.session, not just memory.
  assert.deepEqual(shared.windowViewState.windowProfiles, { 1: { kind: "none" } });

  // A fresh harness sharing the same session store simulates an event-page restart.
  const harness2 = createHarness({ sessionData: shared });
  await settle();

  const state = await harness2.request({ type: "lens-state", windowId: 1 });
  assert.equal(state.windowProfile.kind, "none");
});

test("lens commands activate slots, cycle through lenses, and show all groups", async () => {
  const lenses = [
    lens("lens_one", "One", []),
    lens("lens_two", "Two", []),
    lens("lens_three", "Three", []),
  ];
  const harness = createHarness({ storage: { lenses } });
  await settle();

  await harness.runCommand("activate-lens-2");
  await waitFor(() => assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_two" }));
  assert.equal(harness.storageData.lastActivation.trigger, "manual");

  const twoLensHarness = createHarness({ storage: { lenses: lenses.slice(0, 2), activeView: { kind: "lens", lensId: "lens_one" } } });
  await settle();
  await twoLensHarness.runCommand("activate-lens-9");
  await settle();
  assert.deepEqual(twoLensHarness.storageData.activeView, { kind: "lens", lensId: "lens_one" });

  await harness.browser.storage.local.set({ activeView: { kind: "all" } });
  await settle();
  await harness.runCommand("cycle-lens-next");
  await waitFor(() => assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_one" }));

  await harness.browser.storage.local.set({ activeView: { kind: "lens", lensId: "lens_three" } });
  await settle();
  await harness.runCommand("cycle-lens-next");
  await waitFor(() => assert.deepEqual(harness.storageData.activeView, { kind: "all" }));

  await harness.browser.storage.local.set({ activeView: { kind: "lens", lensId: "lens_two" } });
  await settle();
  await harness.runCommand("show-all-groups");
  await waitFor(() => assert.deepEqual(harness.storageData.activeView, { kind: "all" }));
});

test("open-tab-search message acknowledges and opens the content overlay path", async () => {
  const harness = createHarness({
    tabs: [{ id: 10, windowId: 1, active: true, url: "https://example.test" }],
  });
  await settle();

  const result = await harness.request({ type: "open-tab-search" });
  await waitFor(() => assert.equal(harness.tabMessages.length, 1));

  assert.equal(result.ok, true);
  assert.deepEqual(harness.tabMessages[0], { tabId: 10, message: { type: "tabsearch-open" } });
});

test("discardCollapsedTabs discards only eligible tabs in newly collapsed groups", async () => {
  const harness = createHarness({
    storage: {
      discardCollapsedTabs: true,
      lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }])],
    },
    groups: [
      { id: 1, windowId: 1, title: "Work", collapsed: true },
      { id: 2, windowId: 1, title: "Other", collapsed: false },
      { id: 3, windowId: 1, title: "Already collapsed", collapsed: true },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: true, url: "https://work.test" },
      { id: 20, windowId: 1, groupId: 2, active: false, url: "https://eligible.test" },
      { id: 21, windowId: 1, groupId: 2, active: false, pinned: true, url: "https://pinned.test" },
      { id: 22, windowId: 1, groupId: 2, active: false, audible: true, url: "https://audio.test" },
      { id: 23, windowId: 1, groupId: 2, active: false, discarded: true, url: "https://discarded.test" },
      { id: 24, windowId: 1, groupId: 2, active: false, url: "about:config" },
      { id: 30, windowId: 1, groupId: 3, active: false, url: "https://already.test" },
    ],
  });
  await settle();

  const result = await harness.request({ type: "lens-activate", view: { kind: "lens", lensId: "lens_work" } });
  await waitFor(() => assert.deepEqual(harness.discardedTabs, [20]));

  assert.equal(result.ok, true);
  assert.equal(harness.tabState.find((tab) => tab.id === 20).discarded, true);
  assert.equal(harness.tabState.find((tab) => tab.id === 30).discarded, undefined);
});

test("discardCollapsedTabs skips a group re-expanded before the deferred discard runs", async () => {
  const harness = createHarness({
    storage: {
      discardCollapsedTabs: true,
      lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }])],
    },
    groups: [
      { id: 1, windowId: 1, title: "Work", collapsed: true },
      { id: 2, windowId: 1, title: "Other", collapsed: false },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: true, url: "https://work.test" },
      { id: 20, windowId: 1, groupId: 2, active: false, url: "https://eligible.test" },
    ],
  });
  await settle();

  // The deferred discard re-queries group state via a windowId-scoped call.
  // Simulate a newer activation re-expanding "Other" right before that read.
  const realQuery = harness.browser.tabGroups.query;
  harness.browser.tabGroups.query = async (query = {}) => {
    if (typeof query.windowId === "number") {
      const other = harness.groupState.find((group) => group.id === 2);
      if (other) other.collapsed = false;
    }
    return realQuery(query);
  };

  const result = await harness.request({ type: "lens-activate", view: { kind: "lens", lensId: "lens_work" } });
  await settle();

  assert.equal(result.ok, true);
  assert.deepEqual(harness.discardedTabs, []);
  assert.equal(harness.tabState.find((tab) => tab.id === 20).discarded, undefined);
});

test("discardCollapsedTabs absent leaves newly collapsed tabs loaded", async () => {
  const harness = createHarness({
    storage: {
      lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }])],
    },
    groups: [
      { id: 1, windowId: 1, title: "Work", collapsed: true },
      { id: 2, windowId: 1, title: "Other", collapsed: false },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: true, url: "https://work.test" },
      { id: 20, windowId: 1, groupId: 2, active: false, url: "https://eligible.test" },
    ],
  });
  await settle();

  const result = await harness.request({ type: "lens-activate", view: { kind: "lens", lensId: "lens_work" } });
  await settle();

  assert.equal(result.ok, true);
  assert.deepEqual(harness.discardedTabs, []);
  assert.equal(harness.tabState.find((tab) => tab.id === 20).discarded, undefined);
});

test("container selectors match groups containing tabs in the named container", async () => {
  const harness = createHarness({
    storage: {
      lenses: [lens("lens_work_container", "Work container", [{ type: "container", value: "Work" }])],
    },
    containers: [
      { cookieStoreId: "firefox-container-work", name: "Work", color: "blue", icon: "briefcase" },
      { cookieStoreId: "firefox-container-personal", name: "Personal", color: "red", icon: "fingerprint" },
    ],
    groups: [
      { id: 1, windowId: 1, title: "Alpha", collapsed: true },
      { id: 2, windowId: 1, title: "Beta", collapsed: false },
      { id: 3, windowId: 2, title: "Gamma", collapsed: false },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: true, cookieStoreId: "firefox-container-work", url: "https://work.test" },
      { id: 20, windowId: 1, groupId: 2, active: false, cookieStoreId: "firefox-container-personal", url: "https://personal.test" },
      { id: 30, windowId: 2, groupId: 3, active: false, cookieStoreId: "firefox-default", url: "https://default.test" },
    ],
  });
  await settle();

  const result = await harness.request({ type: "lens-activate", view: { kind: "lens", lensId: "lens_work_container" } });

  assert.equal(result.ok, true);
  assert.equal(harness.groupState.find((group) => group.id === 1).collapsed, false);
  assert.equal(harness.groupState.find((group) => group.id === 2).collapsed, true);
  assert.equal(harness.groupState.find((group) => group.id === 3).collapsed, true);
  assert.deepEqual(harness.storageData.expandedGroups, ["Alpha"]);
});

test("container selectors are ignored safely when contextualIdentities is unavailable", async () => {
  const harness = createHarness({
    storage: {
      lenses: [lens("lens_work_container", "Work container", [{ type: "container", value: "Work" }])],
    },
    groups: [
      { id: 1, windowId: 1, title: "Alpha", collapsed: true },
      { id: 2, windowId: 1, title: "Beta", collapsed: true },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: false, cookieStoreId: "firefox-container-work", url: "https://work.test" },
      { id: 20, windowId: 1, groupId: 2, active: false, cookieStoreId: "firefox-default", url: "https://default.test" },
    ],
  });
  await settle();

  const result = await harness.request({ type: "lens-activate", view: { kind: "lens", lensId: "lens_work_container" } });

  assert.equal(result.ok, true);
  assert.equal(harness.storageData.lastAction, "no_matching_group");
  assert.equal(harness.groupState.every((group) => group.collapsed === false), true);
});

test("tabsearch-move-container recreates only http tabs in the target container and returns a fresh list", async () => {
  const harness = createHarness({
    containers: [{ cookieStoreId: "firefox-container-work", name: "Work", color: "blue", icon: "briefcase" }],
    tabs: [
      { id: 1, windowId: 1, index: 0, title: "One", url: "https://one.test", active: false, cookieStoreId: "firefox-default" },
      { id: 2, windowId: 1, index: 1, title: "About", url: "about:config", active: false, cookieStoreId: "firefox-default" },
      { id: 3, windowId: 1, index: 2, title: "Two", url: "http://two.test", active: false, pinned: true, cookieStoreId: "firefox-default" },
    ],
  });
  await settle();

  const result = await harness.request({
    type: "tabsearch-move-container",
    tabIds: [1, 2, 3],
    cookieStoreId: "firefox-container-work",
  });

  assert.deepEqual(harness.tabCreations.map((entry) => ({
    url: entry.url,
    cookieStoreId: entry.cookieStoreId,
    pinned: entry.pinned,
    index: entry.index,
  })), [
    { url: "https://one.test", cookieStoreId: "firefox-container-work", pinned: false, index: 1 },
    { url: "http://two.test", cookieStoreId: "firefox-container-work", pinned: true, index: 3 },
  ]);
  assert.deepEqual(harness.removedTabs, [1, 3]);
  assert.equal(result.some((tab) => tab.id === 1 || tab.id === 3), false);
  assert.equal(result.some((tab) => tab.id === 2 && tab.url === "about:config"), true);
  assert.equal(result.filter((tab) => tab.cookieStoreId === "firefox-container-work").length, 2);
});

test("lens sync pushes edited lenses and lens order to storage.sync when enabled", async () => {
  const localLens = lens("lens_sync", "Sync me", [{ type: "title", value: "Sync" }]);
  const harness = createHarness({
    storage: { syncLenses: true, lenses: [localLens] },
    storageSync: {},
  });
  await waitFor(() => assert.ok(harness.syncData.lensOrder));
  harness.syncSets.length = 0;

  const result = await harness.request({
    type: "lens-update",
    lensId: "lens_sync",
    patch: { name: "Synced name" },
  });
  await settle();
  assert.equal(result.ok, true);
  const timer = [...harness.timers.entries()].find(([, entry]) => entry.delay === 2000);
  assert.ok(timer, "lens sync push is debounced");
  harness.runTimer(timer[0]);
  await waitFor(() => assert.equal(harness.syncData["lens/lens_sync"].lens.name, "Synced name"));

  assert.deepEqual(harness.syncData.lensOrder.ids, ["lens_sync"]);
  assert.ok(harness.syncSets.some((values) => values["lens/lens_sync"] && values.lensOrder));
});

test("lens sync retries pending edits after a failed storage.sync write", async () => {
  const localLens = lens("lens_sync", "Sync me", [{ type: "title", value: "Sync" }]);
  const harness = createHarness({
    storage: { syncLenses: true, lenses: [localLens] },
    storageSync: {},
  });
  await waitFor(() => assert.ok(harness.syncData.lensOrder));
  harness.syncSets.length = 0;

  const realSet = harness.browser.storage.sync.set;
  let failNextSet = true;
  harness.browser.storage.sync.set = async (values) => {
    if (failNextSet) {
      failNextSet = false;
      throw new Error("sync unavailable");
    }
    return realSet(values);
  };

  await harness.request({
    type: "lens-update",
    lensId: "lens_sync",
    patch: { name: "Synced name" },
  });
  await settle();

  const firstTimer = [...harness.timers.entries()].find(([, entry]) => entry.delay === 2000);
  assert.ok(firstTimer, "initial push is debounced");
  harness.runTimer(firstTimer[0]);
  await settle();

  // The write failed, so the new name must NOT be persisted yet and a retry
  // must be queued rather than the pending state being cleared.
  assert.equal(harness.syncData["lens/lens_sync"].lens.name, "Sync me");
  const retryTimer = [...harness.timers.entries()].find(([, entry]) => entry.delay === 2000);
  assert.ok(retryTimer, "a retry push is scheduled after the failed write");

  harness.runTimer(retryTimer[0]);
  await waitFor(() => assert.equal(
    harness.syncData["lens/lens_sync"] && harness.syncData["lens/lens_sync"].lens.name,
    "Synced name",
  ));
});

test("lens sync applies newer inbound lenses, ignores older inbound lenses, and stays quiet when disabled", async () => {
  const localLens = { ...lens("lens_sync", "Local", [{ type: "title", value: "Local" }]), updatedAt: 1000 };
  const harness = createHarness({
    storage: { syncLenses: true, lenses: [localLens], lensSyncMeta: { lensOrderUpdatedAt: 1000 } },
    storageSync: { lensOrder: { ids: ["lens_sync"], updatedAt: 1000 } },
  });
  await settle();

  await harness.browser.storage.sync.set({
    "lens/lens_sync": { lens: { ...localLens, name: "Remote newer", updatedAt: 2000 }, schedule: null },
  });
  await waitFor(() => assert.equal(harness.storageData.lenses[0].name, "Remote newer"));

  await harness.browser.storage.sync.set({
    "lens/lens_sync": { lens: { ...localLens, name: "Remote older", updatedAt: 1500 }, schedule: null },
  });
  await settle();
  assert.equal(harness.storageData.lenses[0].name, "Remote newer");

  const disabled = createHarness({
    storage: { lenses: [localLens] },
    storageSync: {},
  });
  await settle();
  await disabled.request({
    type: "lens-update",
    lensId: "lens_sync",
    patch: { name: "Local only" },
  });
  await settle();
  assert.deepEqual(disabled.syncSets, []);
  assert.deepEqual(disabled.syncData, {});
});

test("lens sync applies the newest snapshot after concurrent inbound pulls", async () => {
  const localLens = { ...lens("lens_sync", "Local", [{ type: "title", value: "Local" }]), updatedAt: 1000 };
  const harness = createHarness({
    storage: { syncLenses: true, lenses: [localLens], lensSyncMeta: { lensOrderUpdatedAt: 1000 } },
    storageSync: { lensOrder: { ids: ["lens_sync"], updatedAt: 1000 } },
  });
  await settle();

  const oldRemote = {
    lensOrder: { ids: ["lens_sync"], updatedAt: 2000 },
    "lens/lens_sync": { lens: { ...localLens, name: "Older remote", updatedAt: 2000 }, schedule: null },
  };
  const newRemote = {
    lensOrder: { ids: ["lens_sync"], updatedAt: 3000 },
    "lens/lens_sync": { lens: { ...localLens, name: "Newer remote", updatedAt: 3000 }, schedule: null },
  };
  const originalSyncGet = harness.browser.storage.sync.get;
  let pullCount = 0;
  harness.browser.storage.sync.get = async (keys) => {
    if (keys === null || keys === undefined) {
      pullCount += 1;
      return clone(pullCount === 1 ? oldRemote : newRemote);
    }
    return originalSyncGet(keys);
  };

  const originalLocalSet = harness.browser.storage.local.set;
  const delayedOldWrite = deferred();
  let inboundWrites = 0;
  harness.browser.storage.local.set = async (values) => {
    if (values.lenses && inboundWrites++ === 0) {
      delayedOldWrite.started = true;
      await delayedOldWrite.promise;
    }
    return originalLocalSet(values);
  };

  for (const listener of harness.storageListeners) {
    listener({ "lens/lens_sync": { oldValue: null, newValue: oldRemote["lens/lens_sync"] } }, "sync");
    listener({ "lens/lens_sync": { oldValue: oldRemote["lens/lens_sync"], newValue: newRemote["lens/lens_sync"] } }, "sync");
  }
  await waitFor(() => assert.equal(delayedOldWrite.started, true));
  delayedOldWrite.resolve();

  await waitFor(() => assert.equal(harness.storageData.lenses[0].name, "Newer remote"));
});

test("bus pairing authenticates hello, handles focus and activateView envelopes, and publishes lensState", async () => {
  const token = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const harness = createHarness({
    storage: {
      busToken: token,
      lenses: [
        lens("lens_focus", "Focus", [{ type: "title", value: "Focus" }], ["com.apple.focus.work"]),
        lens("lens_unique", "Unique", [{ type: "title", value: "Unique" }]),
      ],
    },
    groups: [
      { id: 1, windowId: 1, title: "Focus", collapsed: true },
      { id: 2, windowId: 1, title: "Unique", collapsed: false },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: false, url: "https://focus.test" },
      { id: 20, windowId: 1, groupId: 2, active: true, url: "https://unique.test" },
    ],
  });
  await settle();

  const { socket } = await authenticateBus(harness, token);
  await waitFor(() => assert.ok(harness.sentMessages.some((message) => message.type === "lensState")));

  await sendSocketFrame(socket, {
    type: "focus",
    schemaVersion: 1,
    payload: { focus: { id: "com.apple.focus.work", name: "Work" } },
  });
  await waitFor(() => assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_focus" }));
  assert.equal(harness.storageData.lastActivation.trigger, "appleFocus");

  harness.sentMessages.length = 0;
  await sendSocketFrame(socket, {
    type: "activateView",
    schemaVersion: 1,
    payload: { view: { kind: "lens", name: "Unique" } },
  });
  await waitFor(() => assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_unique" }));
  await waitFor(() => assert.equal(harness.sentMessages.filter((message) => message.type === "lensState").length, 1));
  assert.equal(harness.storageData.lastActivation.trigger, "external");
  assert.equal(harness.storageData.lastActivation.triggerId, "ws");
  assert.deepEqual(harness.sentMessages[0], {
    type: "lensState",
    schemaVersion: 1,
    payload: {
      activeView: { kind: "lens", lensId: "lens_unique" },
      lens: { id: "lens_unique", name: "Unique", icon: "target", color: null },
      lastActivation: harness.storageData.lastActivation,
    },
  });
});

test("a frame arriving during token lookup does not break the handshake", async () => {
  const harness = createHarness({ storage: { busToken: BUS_TOKEN } });
  await settle();

  const originalGet = harness.browser.storage.local.get;
  const tokenRead = deferred();
  harness.browser.storage.local.get = async (keys) => {
    if (keys === "busToken") {
      tokenRead.started = true;
      await tokenRead.promise;
    }
    return originalGet(keys);
  };

  const socket = harness.sockets[0];
  socket.onopen();
  socket.onmessage({
    data: JSON.stringify({
      type: "hello",
      schemaVersion: 1,
      payload: { nonce: "00112233445566778899aabbccddeeff" },
    }),
  });
  await waitFor(() => assert.equal(tokenRead.started, true));
  socket.onmessage({
    data: JSON.stringify({
      type: "focus",
      schemaVersion: 1,
      payload: { focus: { id: "com.apple.focus.work" } },
    }),
  });
  tokenRead.resolve();

  await waitFor(() => assert.ok(harness.sentMessages.some((message) => message.type === "auth")));
  assert.equal(socket.readyState, harness.context.WebSocket.OPEN);
  assert.notEqual(harness.storageData.busPairingStatus, "pairing_failed");
});

test("bus pairing rejects wrong server MACs and missing tokens", async () => {
  const token = "abcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcd";
  const wrongMacHarness = createHarness({ storage: { busToken: token } });
  await settle();
  const wrongSocket = wrongMacHarness.sockets[0];
  wrongSocket.onopen();
  await sendSocketFrame(wrongSocket, {
    type: "hello",
    schemaVersion: 1,
    payload: { nonce: "11112222333344445555666677778888" },
  });
  await waitFor(() => assert.equal(wrongMacHarness.sentMessages[0] && wrongMacHarness.sentMessages[0].type, "auth"));

  await sendSocketFrame(wrongSocket, { type: "authOk", schemaVersion: 1, payload: { mac: "00" } });
  await waitFor(() => assert.equal(wrongMacHarness.storageData.busPairingStatus, "pairing_failed"));
  assert.equal(wrongSocket.readyState, wrongMacHarness.context.WebSocket.CLOSED);

  const missingTokenHarness = createHarness();
  await settle();
  const missingTokenSocket = missingTokenHarness.sockets[0];
  missingTokenSocket.onopen();
  await sendSocketFrame(missingTokenSocket, {
    type: "hello",
    schemaVersion: 1,
    payload: { nonce: "99990000111122223333444455556666" },
  });
  await waitFor(() => assert.equal(missingTokenHarness.storageData.busPairingStatus, "pairing_required"));
  assert.equal(missingTokenSocket.readyState, missingTokenHarness.context.WebSocket.CLOSED);
  assert.deepEqual(missingTokenHarness.sentMessages, []);
});

test("legacy bus frames still handle focus but ignore unauthenticated activateView", async () => {
  const harness = createHarness({
    storage: {
      lenses: [
        lens("lens_focus", "Focus", [{ type: "title", value: "Focus" }], ["com.apple.focus.work"]),
        lens("lens_unique", "Unique", [{ type: "title", value: "Unique" }]),
      ],
    },
    groups: [
      { id: 1, windowId: 1, title: "Focus", collapsed: true },
      { id: 2, windowId: 1, title: "Unique", collapsed: false },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: false, url: "https://focus.test" },
      { id: 20, windowId: 1, groupId: 2, active: true, url: "https://unique.test" },
    ],
  });
  await settle();
  const socket = harness.sockets[0];
  socket.onopen();

  await sendSocketFrame(socket, {
    type: "focus",
    schemaVersion: 1,
    payload: { focus: { id: "com.apple.focus.work", name: "Work" } },
  });
  await waitFor(() => assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_focus" }));
  assert.equal(harness.storageData.busPairingStatus, "legacy (unpaired)");

  await sendSocketFrame(socket, {
    type: "activateView",
    schemaVersion: 1,
    payload: { view: { kind: "lens", name: "Unique" } },
  });
  await settle();
  assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_focus" });
  assert.equal(harness.consoleWarnings.length, 1);
});

test("bus rejects a non-hello first frame once a busToken is configured, instead of downgrading to legacy", async () => {
  const token = "abcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcd";
  const harness = createHarness({
    storage: {
      busToken: token,
      lenses: [lens("lens_focus", "Focus", [{ type: "title", value: "Focus" }], ["com.apple.focus.work"])],
    },
    groups: [
      { id: 1, windowId: 1, title: "Focus", collapsed: true },
    ],
    tabs: [{ id: 10, windowId: 1, groupId: 1, active: true, url: "https://focus.test" }],
  });
  await settle();
  const socket = harness.sockets[0];
  socket.onopen();

  // Peer skips `hello`/`auth` entirely and goes straight for an
  // automation-triggering frame -- the legacy-bus PoC.
  await sendSocketFrame(socket, {
    type: "focus",
    schemaVersion: 1,
    payload: { focus: { id: "com.apple.focus.work", name: "Work" } },
  });

  assert.equal(harness.storageData.busPairingStatus, "pairing_failed");
  assert.equal(socket.readyState, harness.context.WebSocket.CLOSED);
  assert.equal(harness.storageData.activeView, undefined);
  assert.deepEqual(harness.sentMessages, []);
});

// ── Regression: stranded focus-tab-groups findings ────────────────────

test("activating a lens keeps focus when the active tab is already in a matching group", async () => {
  const harness = createHarness({
    storage: { lenses: [lens("lens_work", "Work", [{ type: "glob", value: "Work*" }])] },
    groups: [
      { id: 1, windowId: 1, title: "Work A", collapsed: true },
      { id: 2, windowId: 1, title: "Work B", collapsed: true },
      { id: 3, windowId: 1, title: "Other", collapsed: false },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: true },
      { id: 20, windowId: 1, groupId: 2, active: false },
      { id: 30, windowId: 1, groupId: 3, active: false },
    ],
  });
  await settle();

  await harness.request({ type: "lens-activate", windowId: 1, view: { kind: "lens", lensId: "lens_work" } });

  // The active tab was already inside a matching group, so no handoff runs and
  // focus is not yanked into the other matching group.
  assert.equal(harness.tabUpdates.some((entry) => entry.patch.active === true), false);
  assert.equal(harness.groupState.find((group) => group.id === 1).collapsed, false);
  assert.equal(harness.groupState.find((group) => group.id === 2).collapsed, false);
  assert.equal(harness.groupState.find((group) => group.id === 3).collapsed, true);
});

test("lens activation leaves a no-match window's active group expanded when it cannot hand off focus", async () => {
  const harness = createHarness({
    storage: { lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }])] },
    groups: [
      { id: 1, windowId: 1, title: "Work", collapsed: true },
      { id: 2, windowId: 2, title: "Other", collapsed: false },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: false },
      { id: 20, windowId: 2, groupId: 2, active: true },
    ],
  });
  await settle();

  const result = await harness.request({ type: "lens-activate", windowId: 1, view: { kind: "lens", lensId: "lens_work" } });

  assert.equal(result.ok, true);
  assert.equal(harness.groupState.find((group) => group.id === 1).collapsed, false);
  // window 2 has no ungrouped tab to receive focus, so its active group stays
  // expanded instead of surfacing a "cannot collapse active group" failure.
  assert.equal(harness.groupState.find((group) => group.id === 2).collapsed, false);
  assert.deepEqual(harness.storageData.updateFailures, []);
  assert.equal(harness.storageData.lastAction, "applied");
});

test("lens activation hands focus to an ungrouped tab so a no-match window's group can collapse", async () => {
  const harness = createHarness({
    storage: { lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }])] },
    groups: [
      { id: 1, windowId: 1, title: "Work", collapsed: true },
      { id: 2, windowId: 2, title: "Other", collapsed: false },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: false },
      { id: 20, windowId: 2, groupId: 2, active: true },
      { id: 21, windowId: 2, groupId: -1, active: false },
    ],
  });
  await settle();

  const result = await harness.request({ type: "lens-activate", windowId: 1, view: { kind: "lens", lensId: "lens_work" } });

  assert.equal(result.ok, true);
  assert.ok(harness.tabUpdates.some((entry) => entry.id === 21 && entry.patch.active === true));
  assert.equal(harness.groupState.find((group) => group.id === 2).collapsed, true);
  assert.deepEqual(harness.storageData.updateFailures, []);
});

test("overlapping schedules: the first enabled matching schedule wins", async () => {
  const harness = createHarness({
    storage: {
      lenses: [
        lens("lens_a", "Alpha", [{ type: "title", value: "Alpha" }]),
        lens("lens_b", "Beta", [{ type: "title", value: "Beta" }]),
      ],
      lensSchedules: [
        { lensId: "lens_a", enabled: true, days: [], start: "09:00", end: "17:00" },
        { lensId: "lens_b", enabled: true, days: [], start: "10:00", end: "12:00" },
      ],
      lastActivation: { trigger: "manual", at: new Date("2026-06-28T10:00:00").getTime() },
    },
    groups: [
      { id: 1, windowId: 1, title: "Alpha", collapsed: true },
      { id: 2, windowId: 1, title: "Beta", collapsed: false },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: false },
      { id: 20, windowId: 1, groupId: 2, active: true },
    ],
  });
  await settle();

  await harness.context.handleScheduleTick(new Date("2026-06-29T11:00:00"));

  // Both windows match 11:00; ties resolve to the first schedule in stored order.
  assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_a" });
});

test("a schedule whose days exclude today does not activate on tick", async () => {
  const harness = createHarness({
    storage: {
      lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }])],
      // days:[2] is Tuesday; the tick below is a Monday.
      lensSchedules: [{ lensId: "lens_work", enabled: true, days: [2], start: "09:00", end: "17:00" }],
      lastActivation: { trigger: "manual", at: new Date("2026-06-28T10:00:00").getTime() },
    },
    groups: [
      { id: 1, windowId: 1, title: "Work", collapsed: true },
      { id: 2, windowId: 1, title: "Other", collapsed: false },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: false },
      { id: 20, windowId: 1, groupId: 2, active: true },
    ],
  });
  await settle();

  await harness.context.handleScheduleTick(new Date("2026-06-29T10:00:00"));

  assert.equal(harness.storageData.lastActivation.trigger, "manual");
  assert.equal(harness.groupState.find((group) => group.title === "Work").collapsed, true);
});

test("parseGroupsFromContent accepts a bare array and coerces string tab indices", () => {
  const { context } = createHarness();

  assert.deepEqual(
    clone(context.parseGroupsFromContent('[{"topic":"A","tabIndices":[0,1]}]')),
    [{ topic: "A", tabIndices: [0, 1] }]
  );
  assert.deepEqual(
    clone(context.parseGroupsFromContent('{"groups":[{"topic":"B","tabIndices":["2","3"]}]}')),
    [{ topic: "B", tabIndices: [2, 3] }]
  );
  // Entries without a topic are dropped; unparseable content yields [].
  assert.deepEqual(clone(context.parseGroupsFromContent('{"groups":[{"tabIndices":[0]}]}')), []);
  assert.deepEqual(clone(context.parseGroupsFromContent("not json at all")), []);
});

test("custom provider surfaces non-HTTP error codes", async () => {
  const baseTabs = [
    { id: 10, url: "https://a.com", title: "A", groupId: -1 },
    { id: 11, url: "https://b.com", title: "B", groupId: -1 },
  ];
  const provider = { kind: "custom", baseURL: "https://api.example.com/v1", model: "m", apiKey: "k" };
  const cases = [
    { name: "unreachable", handler: async () => { throw new Error("boom"); }, code: "cloud_unreachable" },
    {
      name: "timeout",
      handler: async () => { const error = new Error("aborted"); error.name = "AbortError"; throw error; },
      code: "cloud_timeout",
    },
    {
      name: "bad json",
      handler: async () => ({ ok: true, status: 200, async json() { throw new Error("not json"); } }),
      code: "cloud_bad_json",
    },
    {
      name: "malformed",
      handler: async () => ({ ok: true, status: 200, async json() { return { choices: [{ message: { content: 42 } }] }; } }),
      code: "cloud_malformed",
    },
  ];
  for (const testCase of cases) {
    const harness = createHarness({
      storage: { aiGroupingEnabled: true, aiProvider: provider },
      tabs: baseTabs,
      fetchHandler: testCase.handler,
    });
    await settle();
    const result = await harness.messageListeners[0]({ type: "ai-group-preview", windowId: 1 });
    assert.equal(result.ok, false, `${testCase.name} fails`);
    assert.equal(result.error, testCase.code, `${testCase.name} -> ${testCase.code}`);
  }
});

test("a windowId-less preview de-duplicates a concurrent auto-group run for the same window", async () => {
  let releaseFetch;
  const gate = new Promise((resolve) => { releaseFetch = resolve; });
  const harness = createHarness({
    currentWindowId: 7,
    storage: {
      aiGroupingEnabled: true,
      aiAutoGroup: true,
      aiProvider: { kind: "custom", baseURL: "https://api.example.com/v1", model: "m", apiKey: "k" },
    },
    tabs: [
      { id: 10, windowId: 7, url: "https://a.com", title: "A", groupId: -1 },
      { id: 11, windowId: 7, url: "https://b.com", title: "B", groupId: -1 },
    ],
    fetchHandler: async () => {
      await gate;
      return { ok: true, status: 200, async json() { return { choices: [{ message: { content: '{"groups":[{"topic":"X","tabIndices":[0,1]}]}' } }] }; } };
    },
  });
  await settle();

  // Preview dispatched without a windowId resolves to the current window (7) and
  // holds the shared inflight slot under the numeric key while fetch is gated.
  const previewPromise = harness.context.handleGroupPreview(undefined);
  await settle();
  assert.equal(harness.fetchCalls.length, 1);

  // Auto-group for the same physical window must see the in-flight preview and skip.
  await harness.context.runAutoGroup(7);
  assert.equal(harness.fetchCalls.length, 1, "auto-group must not start a second clustering pass");

  releaseFetch();
  await previewPromise;
  await settle();
});

test("a dismiss during an in-flight preview does not repopulate the proposal cache", async () => {
  let releaseFetch;
  const gate = new Promise((resolve) => { releaseFetch = resolve; });
  const harness = createHarness({
    currentWindowId: 7,
    storage: {
      aiGroupingEnabled: true,
      aiProvider: { kind: "custom", baseURL: "https://api.example.com/v1", model: "m", apiKey: "k" },
    },
    tabs: [
      { id: 10, windowId: 7, url: "https://a.com", title: "A", groupId: -1 },
      { id: 11, windowId: 7, url: "https://b.com", title: "B", groupId: -1 },
    ],
    fetchHandler: async () => {
      await gate;
      return { ok: true, status: 200, async json() { return { choices: [{ message: { content: '{"groups":[{"topic":"X","tabIndices":[0,1]}]}' } }] }; } };
    },
  });
  await settle();

  const previewPromise = harness.context.handleGroupPreview(7);
  await settle();
  assert.equal(harness.fetchCalls.length, 1);

  // User dismisses the proposal while the preview is still computing.
  harness.context.handleGroupClear(7);

  releaseFetch();
  await previewPromise;
  await settle();

  assert.equal(
    vm.runInContext("lastProposalByWindow.has(7)", harness.context),
    false,
    "a dismissed proposal must not be repopulated by the in-flight preview",
  );
});

test("a manual preview waits for an in-flight auto-group instead of racing a second clustering pass", async () => {
  let releaseFetch;
  const gate = new Promise((resolve) => { releaseFetch = resolve; });
  const harness = createHarness({
    currentWindowId: 7,
    storage: {
      aiGroupingEnabled: true,
      aiAutoGroup: true,
      aiProvider: { kind: "custom", baseURL: "https://api.example.com/v1", model: "m", apiKey: "k" },
    },
    tabs: [
      { id: 10, windowId: 7, url: "https://a.com", title: "A", groupId: -1 },
      { id: 11, windowId: 7, url: "https://b.com", title: "B", groupId: -1 },
    ],
    fetchHandler: async () => {
      await gate;
      return { ok: true, status: 200, async json() { return { choices: [{ message: { content: '{"groups":[{"topic":"X","tabIndices":[0,1]}]}' } }] }; } };
    },
  });
  await settle();

  // Auto-group starts and hangs mid-compute (fetch gated).
  const autoPromise = harness.context.runAutoGroup(7);
  await settle();
  assert.equal(harness.fetchCalls.length, 1, "auto-group is computing");

  // A manual preview for the same window must wait for the auto pass rather than
  // firing a second concurrent clustering call.
  const previewPromise = harness.context.handleGroupPreview(7);
  await settle();
  assert.equal(harness.fetchCalls.length, 1, "manual preview must not race a second clustering pass");

  releaseFetch();
  await autoPromise;
  await previewPromise;
  await settle();
});

test("lensState payload reads activeView and lastActivation from one consistent snapshot", async () => {
  const harness = createHarness({
    storage: {
      lenses: [lens("lens_x", "X", [{ type: "title", value: "X" }])],
      activeView: { kind: "all" },
      lastActivation: { trigger: "manual", at: 1 },
    },
  });
  await settle();

  const realGet = harness.browser.storage.local.get;
  const realSet = harness.browser.storage.local.set;
  let interfered = false;
  harness.browser.storage.local.get = async (keys) => {
    const result = await realGet(keys);
    const wantsActiveView = keys === "activeView" || (Array.isArray(keys) && keys.includes("activeView"));
    if (!interfered && wantsActiveView) {
      // A new activation commits atomically right after this snapshot read.
      interfered = true;
      await realSet({ activeView: { kind: "lens", lensId: "lens_x" }, lastActivation: { trigger: "calendar", at: 2 } });
    }
    return result;
  };

  const payload = await harness.context.lensStatePayload();
  // The snapshot must be internally consistent: the "all" view it read pairs
  // with the "manual" activation, never the interfering calendar activation.
  assert.equal(payload.activeView.kind, "all");
  assert.equal(payload.lastActivation.trigger, "manual");
});

test("overlapping schedule-alarm syncs reconcile to the latest state in order", async () => {
  const schedule = (enabled) => ({
    lensId: "lens_x",
    enabled,
    days: [0, 1, 2, 3, 4, 5, 6],
    start: "09:00",
    end: "17:00",
  });
  const harness = createHarness({
    storage: { lensSchedules: [schedule(true)] },
  });
  await settle();

  const alarmName = vm.runInContext("SCHEDULE_ALARM_NAME", harness.context);
  const ops = [];
  const realCreate = harness.browser.alarms.create;
  const realClear = harness.browser.alarms.clear;
  harness.browser.alarms.create = (name, config) => { ops.push(`create:${name}`); return realCreate(name, config); };
  harness.browser.alarms.clear = (name) => { ops.push(`clear:${name}`); return realClear(name); };

  const realGet = harness.browser.storage.local.get;
  const gate = deferred();
  let scheduleReads = 0;
  harness.browser.storage.local.get = async (keys) => {
    if (keys === "lensSchedules") {
      scheduleReads += 1;
      if (scheduleReads === 1) {
        const snapshot = await realGet(keys); // capture enabled state now
        await gate.promise;
        return snapshot;
      }
    }
    return realGet(keys);
  };

  const first = harness.context.syncScheduleAlarm(); // reads enabled (gated)
  await settle();
  harness.storageData.lensSchedules = [schedule(false)];
  const second = harness.context.syncScheduleAlarm(); // must run strictly after first
  await settle();
  gate.resolve();
  await Promise.all([first, second]);

  // Serialized: create (enabled) then clear (disabled). Never clear-then-create,
  // which would leave a stale alarm running after schedules were disabled.
  assert.deepEqual(ops, [`create:${alarmName}`, `clear:${alarmName}`]);
});

test("tab search drag-to-group waits for an in-flight grouping pass on the same window", async () => {
  const harness = createHarness({
    currentWindowId: 1,
    groups: [{ id: 7, windowId: 1, title: "Work", color: "purple" }],
    tabs: [
      { id: 20, windowId: 1, url: "https://a.com", title: "A", groupId: -1 },
      { id: 30, windowId: 1, url: "https://b.com", title: "B", groupId: -1 },
    ],
  });
  await settle();

  const realGroup = harness.browser.tabs.group;
  const gate = deferred();
  const groupCalls = [];
  harness.browser.tabs.group = async (arg) => {
    groupCalls.push(arg);
    if (groupCalls.length === 1) await gate.promise;
    return realGroup(arg);
  };

  // First: a titled grouping goes through applyTabGrouping -> withGroupingLock.
  const first = harness.request({ type: "tabsearch-group", tabIds: [20], title: "New", windowId: 1 });
  await settle();
  assert.equal(groupCalls.length, 1, "first grouping is applying under the lock");

  // Drag tab 30 onto existing group 7 while the first pass holds the window lock.
  const drag = harness.request({ type: "tabsearch-group", tabIds: [30], groupId: 7, windowId: 1 });
  await settle();
  assert.equal(groupCalls.length, 1, "drag-to-group must wait for the in-flight grouping lock");

  gate.resolve();
  await Promise.all([first, drag]);
  assert.equal(groupCalls.length, 2);
  assert.equal(harness.tabState.find((tab) => tab.id === 30).groupId, 7);
});

test("truncateList caps long group lists for notifications", () => {
  const { context } = createHarness();

  // NOTIFICATION_LIST_MAX is 12; a longer list is capped with an overflow tail.
  const many = Array.from({ length: 15 }, (_, index) => `G${index + 1}`);
  assert.match(context.truncateList(many), /\(\+3 more\)$/);
  // Short lists join in full.
  assert.equal(context.truncateList(["A", "B"]), "A, B");
});

// ── Regression: concurrency/robustness findings ───────────────────────

test("an AI grouping request before hello never downgrades a token-configured socket to legacy", async () => {
  const harness = createHarness({ storage: { busToken: BUS_TOKEN } });
  await settle();
  const socket = harness.sockets[0];
  socket.onopen();
  await settle();

  // Socket is OPEN but UNAUTHENTICATED. A grouping request racing the daemon's
  // hello must not promote the socket to legacy while a token is configured.
  await assert.rejects(
    harness.context.requestTabGrouping([{ index: 0, title: "A", url: "https://a.test" }])
  );
  assert.notEqual(harness.storageData.busPairingStatus, "legacy (unpaired)");
  assert.ok(!harness.sentMessages.some((m) => m.type === "groupTabs"), "no groupTabs sent pre-auth");

  // hello still starts the HMAC handshake on the same socket.
  await sendSocketFrame(socket, {
    type: "hello",
    schemaVersion: 1,
    payload: { nonce: "00112233445566778899aabbccddeeff" },
  });
  await waitFor(() => assert.ok(harness.sentMessages.some((m) => m.type === "auth")));
});

test("concurrent same-title Tab Search grouping creates one group and merges the second", async () => {
  const harness = createHarness({
    currentWindowId: 1,
    tabs: [
      { id: 20, windowId: 1, title: "Docs A", url: "https://a.example.com", groupId: -1, active: true },
      { id: 21, windowId: 1, title: "Docs B", url: "https://b.example.com", groupId: -1 },
    ],
  });
  await settle();

  // Fire both same-title groupings before either resolves: the per-window
  // grouping lock must serialize them so the second merges into the first's
  // group instead of creating a duplicate.
  const first = harness.request({ type: "tabsearch-group", tabIds: [20], title: "Docs" });
  const second = harness.request({ type: "tabsearch-group", tabIds: [21], title: "Docs" });
  await Promise.all([first, second]);

  const docsGroups = harness.groupState.filter((group) => group.title === "Docs");
  assert.equal(docsGroups.length, 1, "only one Docs group is created");
  const groupId = docsGroups[0].id;
  assert.equal(harness.tabState.find((tab) => tab.id === 20).groupId, groupId);
  assert.equal(harness.tabState.find((tab) => tab.id === 21).groupId, groupId);
});

test("a lens saved during startup migration survives alongside the migrated lenses", async () => {
  const harness = createHarness({
    storage: {
      [LEGACY_KEY]: { "com.apple.focus.work": ["Work"] },
      focusCatalog: { "com.apple.focus.work": { name: "Work", icon: "briefcase", color: null } },
    },
    groups: [{ id: 1, windowId: 1, title: "New", collapsed: false }],
    tabs: [{ id: 10, windowId: 1, groupId: 1, active: true }],
  });
  // Do NOT settle first: migration is still in flight. Saving a lens now must
  // queue behind the migration barrier so neither write clobbers the other.
  const savePromise = harness.request({ type: "lens-save", source: "group", groupTitle: "New", name: "New Lens" });
  await settle();
  const saved = await savePromise;

  assert.equal(saved.ok, true);
  assert.equal(harness.storageData.schemaVersion, 2);
  const names = harness.storageData.lenses.map((entry) => entry.name).sort();
  assert.deepEqual(names, ["New Lens", "Work"]);
});

test("lens-import validates and appends a portable lens through the serialized queue", async () => {
  const harness = createHarness({
    storage: { lenses: [lens("lens_a", "A", [{ type: "title", value: "A" }])] },
  });
  await settle();

  const code = JSON.stringify({
    tabloupeLens: 1,
    lens: { name: "Imported", icon: "star", color: "#123456", groupSelectors: [{ type: "title", value: "X" }] },
  });
  const result = await harness.request({ type: "lens-import", code });
  assert.equal(result.ok, true);
  assert.equal(result.lens.name, "Imported");
  assert.ok(result.lens.id.startsWith("lens_"));
  assert.equal(result.lens.triggers.appleFocusIds.length, 0);
  assert.equal(result.lens.triggers.calendarPatterns.length, 0);
  assert.deepEqual(harness.storageData.lenses.map((entry) => entry.name), ["A", "Imported"]);

  const before = JSON.stringify(harness.storageData.lenses);
  const badJson = await harness.request({ type: "lens-import", code: "not json" });
  assert.equal(badJson.ok, false);
  assert.equal(badJson.error, "invalid_code");
  const badShape = await harness.request({ type: "lens-import", code: JSON.stringify({ foo: 1 }) });
  assert.equal(badShape.ok, false);
  assert.equal(JSON.stringify(harness.storageData.lenses), before, "invalid imports never write");
});

test("tabsearch-activate returns a structured error when the tab was already closed", async () => {
  const harness = createHarness({
    currentWindowId: 1,
    tabs: [{ id: 20, windowId: 1, title: "Docs", url: "https://docs.example.com", active: false, failActivate: true }],
  });
  await settle();

  const result = await harness.request({ type: "tabsearch-activate", tabId: 20, windowId: 1 });
  assert.equal(result.ok, false);
  assert.equal(result.error, "tab_not_found");
});

test("open-tab-search opens a standalone page when the overlay cannot reach the active tab", async () => {
  const noTab = createHarness({ tabs: [] });
  await settle();
  const noResult = await noTab.request({ type: "open-tab-search" });
  assert.equal(noResult.ok, false);
  assert.equal(noResult.error, "no_active_tab");

  const privileged = createHarness({
    failTabMessage: true,
    tabs: [{ id: 7, windowId: 1, url: "about:addons", active: true }],
  });
  await settle();
  const privResult = await privileged.request({ type: "open-tab-search" });
  assert.equal(privResult.ok, true);
  assert.deepEqual(privileged.tabCreations, [
    { url: "moz-extension://tab-lens/tabsearch.html?tabsearchOpen=1", active: true },
  ]);
  assert.equal(privileged.removedTabs.length, 0);
  assert.equal(privileged.notifications.length, 0);
});

test("concurrent local changes record both lens and prefs sync timestamps without clobbering", async () => {
  const harness = createHarness({
    storage: { syncLenses: true, lenses: [lens("lens_a", "A", [{ type: "title", value: "A" }])] },
    storageSync: {},
  });
  await settle();

  // Two near-simultaneous local edits (a lens change and a prefs change) each
  // read-modify-write lensSyncMeta; serialization must keep both timestamps.
  await harness.browser.storage.local.set({ lenses: [lens("lens_a", "A2", [{ type: "title", value: "A" }])] });
  await harness.browser.storage.local.set({ aiGroupingPrompt: "custom" });
  await waitFor(() => {
    const meta = harness.storageData.lensSyncMeta || {};
    assert.ok(meta.lensOrderUpdatedAt > 0, "lens timestamp recorded");
    assert.ok(meta.prefsUpdatedAt > 0, "prefs timestamp recorded");
  });
});

test("startup retries a transient lens migration write before unblocking lens operations", async () => {
  const harness = createHarness({
    storage: { [LEGACY_KEY]: { "com.apple.focus.work": ["Work"] } },
  });
  const originalSet = harness.browser.storage.local.set;
  let migrationWrites = 0;
  harness.browser.storage.local.set = async (values) => {
    if (Object.prototype.hasOwnProperty.call(values, "schemaVersion")) {
      migrationWrites += 1;
      if (migrationWrites === 1) {
        throw new Error("temporary migration storage failure");
      }
    }
    return originalSet(values);
  };

  await settle();

  assert.equal(migrationWrites, 2);
  assert.equal(harness.storageData.schemaVersion, 2);
  assert.equal(harness.storageData.lenses.length, 1);
});

test("a failed Focus seen-state write does not prevent lens activation", async () => {
  const harness = createHarness({
    storage: { lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }], ["com.apple.focus.work"])] },
    ...twoGroups(),
  });
  await settle();
  const originalSet = harness.browser.storage.local.set;
  harness.browser.storage.local.set = async (values) => {
    if (Object.prototype.hasOwnProperty.call(values, "seenFocusIds")) {
      throw new Error("seen-state unavailable");
    }
    return originalSet(values);
  };

  await harness.context.handleMessage({
    type: "focus",
    payload: { focus: { id: "com.apple.focus.work", name: "Work" } },
  });

  assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_work" });
  assert.equal(harness.groupState.find((group) => group.title === "Work").collapsed, false);
  assert.ok(harness.consoleErrors.some(([message]) => message === "Focus seen-state error:"));
});

test("Focus-off retains its trigger marker until fallback activation succeeds", async () => {
  const harness = createHarness({
    storage: {
      automationFallback: { kind: "lens", lensId: "lens_other" },
      lenses: [
        lens("lens_work", "Work", [{ type: "title", value: "Work" }], ["com.apple.focus.work"]),
        lens("lens_other", "Other", [{ type: "title", value: "Other" }]),
      ],
    },
    groups: [
      { id: 1, title: "Work", collapsed: true },
      { id: 2, title: "Other", collapsed: false },
    ],
    tabs: [
      { id: 10, groupId: 1, active: false },
      { id: 20, groupId: 2, active: true, failActivate: false },
    ],
  });
  await settle();

  await harness.context.handleMessage({
    type: "focus",
    payload: { focus: { id: "com.apple.focus.work" } },
  });
  harness.tabState.find((tab) => tab.id === 20).failActivate = true;
  await harness.context.handleMessage({ type: "focus", payload: { focus: null } });

  assert.equal(harness.storageData.lastAppliedAppleFocusId, "com.apple.focus.work");
  assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_work" });

  harness.tabState.find((tab) => tab.id === 20).failActivate = false;
  await harness.context.handleMessage({ type: "focus", payload: { focus: null } });

  assert.equal(harness.storageData.lastAppliedAppleFocusId, null);
  assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_other" });
});

test("activation commits the requested view when diagnostic persistence fails after group updates", async () => {
  const harness = createHarness({
    storage: { lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }])] },
    ...twoGroups(),
  });
  await settle();
  const originalSet = harness.browser.storage.local.set;
  harness.browser.storage.local.set = async (values) => {
    if (Object.prototype.hasOwnProperty.call(values, "lastAction")) {
      throw new Error("diagnostics unavailable");
    }
    return originalSet(values);
  };

  const result = await harness.request({
    type: "lens-activate",
    windowId: 1,
    view: { kind: "lens", lensId: "lens_work" },
  });

  assert.equal(result.ok, true);
  assert.equal(harness.groupState.find((group) => group.title === "Work").collapsed, false);
  assert.equal(harness.groupState.find((group) => group.title === "Other").collapsed, true);
  assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_work" });
  assert.equal(harness.storageData.lastActivation.trigger, "manual");
});

test("window-profile activation reports a partial failure after applying other windows", async () => {
  const harness = createHarness({
    storage: {
      lenses: [
        lens("lens_work", "Work", [{ type: "title", value: "Work" }], ["com.apple.focus.work"]),
        lens("lens_personal", "Personal", [{ type: "title", value: "Personal" }]),
      ],
    },
    groups: [
      { id: 1, windowId: 1, title: "Work", collapsed: true },
      { id: 2, windowId: 1, title: "Other", collapsed: false },
      { id: 3, windowId: 2, title: "Work", collapsed: false },
      { id: 4, windowId: 2, title: "Personal", collapsed: true },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: false },
      { id: 11, windowId: 1, groupId: 2, active: true },
      { id: 20, windowId: 2, groupId: 3, active: true },
      { id: 21, windowId: 2, groupId: 4, active: false, failActivate: true },
    ],
  });
  await settle();
  await harness.request({
    type: "window-profile-set",
    windowId: 2,
    profile: { kind: "lens", lensId: "lens_personal" },
  });

  await harness.context.handleMessage({
    type: "focus",
    payload: { focus: { id: "com.apple.focus.work" } },
  });

  assert.equal(harness.groupState.find((group) => group.id === 1).collapsed, false);
  assert.equal(harness.groupState.find((group) => group.id === 2).collapsed, true);
  assert.equal(harness.groupState.find((group) => group.id === 3).collapsed, false);
  assert.equal(harness.groupState.find((group) => group.id === 4).collapsed, true);
  assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_work" });
  assert.equal(harness.storageData.lastAction, "activation_partial");
  assert.deepEqual(harness.storageData.windowFailures, [2]);
  assert.equal(harness.storageData.lastAppliedAppleFocusId, undefined);
});

test("session window-state persistence coalesces rapid superseded snapshots", async () => {
  const harness = createHarness({
    storage: { lenses: [lens("lens_personal", "Personal", [{ type: "title", value: "Personal" }])] },
  });
  const originalSet = harness.browser.storage.session.set;
  const firstWrite = deferred();
  let writes = 0;
  harness.browser.storage.session.set = async (values) => {
    writes += 1;
    if (writes === 1) {
      firstWrite.started = true;
      await firstWrite.promise;
    }
    return originalSet(values);
  };
  await settle();

  const first = harness.context.handleWindowProfileSet({ windowId: 1, profile: { kind: "none" } });
  await waitFor(() => assert.equal(firstWrite.started, true));
  const second = harness.context.handleWindowProfileSet({
    windowId: 1,
    profile: { kind: "lens", lensId: "lens_personal" },
  });
  const third = harness.context.handleWindowProfileSet({ windowId: 1, profile: { kind: "default" } });
  firstWrite.resolve();
  await Promise.all([first, second, third]);

  assert.equal(writes, 2, "only the in-flight and final snapshots are written");
  assert.deepEqual(harness.sessionData.windowViewState.windowProfiles, {});
});

test("lens sync timestamp recording coalesces local edits while a sync operation is blocked", async () => {
  const harness = createHarness();
  await settle();
  const originalGet = harness.browser.storage.local.get;
  const blocked = deferred();
  let metadataReads = 0;
  harness.browser.storage.local.get = async (keys) => {
    if (keys === "lensSyncMeta") {
      metadataReads += 1;
      await blocked.promise;
    }
    return originalGet(keys);
  };

  const writes = Array.from({ length: 20 }, () =>
    harness.context.recordLocalLensSyncTimestamps({ lenses: {} }));
  await waitFor(() => assert.equal(metadataReads, 1));
  blocked.resolve();
  await Promise.all(writes);
  assert.equal(metadataReads, 1, "all pending edits share one timestamp mutation");
});

test("inbound state frames coalesce to the newest pending frame", async () => {
  const harness = createHarness();
  await settle();
  const blocked = deferred();
  const handled = [];
  const first = harness.context.enqueueFocusWork(async () => {
    handled.push("first");
    await blocked.promise;
  }, { bus: true, coalesceKey: "focus" });
  await waitFor(() => assert.deepEqual(handled, ["first"]));
  const queued = Array.from({ length: 20 }, (_, index) =>
    harness.context.enqueueFocusWork(() => handled.push(index), { bus: true, coalesceKey: "focus" }));
  blocked.resolve();
  await Promise.all([first, ...queued]);
  assert.deepEqual(handled, ["first", 19]);
});

test("Focus metadata retains a bounded recent catalog and seen-id set", async () => {
  const seenFocusIds = Object.fromEntries(
    Array.from({ length: 200 }, (_, index) => [`focus-${index}`, { firstSeen: index, lastSeen: index }]),
  );
  const focusCatalog = Object.fromEntries(
    Array.from({ length: 200 }, (_, index) => [`focus-${index}`, { name: `Focus ${index}`, icon: "target", color: null }]),
  );
  const harness = createHarness({ storage: { seenFocusIds, focusCatalog } });
  await settle();

  await harness.context.handleMessage({ type: "focus", payload: { focus: { id: "focus-current", name: "Current" } } });

  assert.equal(Object.keys(harness.storageData.seenFocusIds).length, 200);
  assert.equal(Object.keys(harness.storageData.focusCatalog).length, 200);
  assert.ok(harness.storageData.seenFocusIds["focus-current"]);
  assert.equal(harness.storageData.focusCatalog["focus-current"].name, "Current");
  assert.equal(harness.storageData.seenFocusIds["focus-0"], undefined);
  assert.equal(harness.storageData.focusCatalog["focus-0"], undefined);
});

test("deleting a lens clears its window override and automation falls back to the requested view", async () => {
  const harness = createHarness({
    storage: {
      lenses: [
        lens("lens_work", "Work", [{ type: "title", value: "Work" }], ["com.apple.focus.work"]),
        lens("lens_personal", "Personal", [{ type: "title", value: "Personal" }]),
      ],
    },
    groups: [
      { id: 1, windowId: 1, title: "Work", collapsed: true },
      { id: 2, windowId: 1, title: "Personal", collapsed: false },
      { id: 3, windowId: 2, title: "Work", collapsed: true },
      { id: 4, windowId: 2, title: "Personal", collapsed: false },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: false },
      { id: 11, windowId: 1, groupId: 2, active: true },
      { id: 20, windowId: 2, groupId: 3, active: false },
      { id: 21, windowId: 2, groupId: 4, active: true },
    ],
  });
  await settle();
  await harness.request({
    type: "window-profile-set",
    windowId: 2,
    profile: { kind: "lens", lensId: "lens_personal" },
  });
  await harness.request({ type: "lens-delete", lensId: "lens_personal" });
  await harness.context.handleMessage({ type: "focus", payload: { focus: { id: "com.apple.focus.work" } } });

  const state = await harness.request({ type: "lens-state", windowId: 2 });
  assert.equal(state.windowProfile.kind, "default");
  assert.equal(harness.groupState.find((group) => group.id === 3).collapsed, false);
  assert.equal(harness.groupState.find((group) => group.id === 4).collapsed, true);
});

test("a failed container query is retried instead of cached as an empty result", async () => {
  const harness = createHarness({ containers: [] });
  await settle();
  let attempts = 0;
  harness.browser.contextualIdentities.query = async () => {
    attempts += 1;
    if (attempts === 1) {
      throw new Error("temporary contextual identity failure");
    }
    return [{ cookieStoreId: "firefox-container-work", name: "Work", color: "blue", icon: "briefcase" }];
  };

  assert.equal(JSON.stringify(await harness.context.getContainers()), "[]");
  assert.equal(JSON.stringify(await harness.context.getContainers()), JSON.stringify([
    { cookieStoreId: "firefox-container-work", name: "Work", color: "blue", icon: "briefcase" },
  ]));
  assert.equal(attempts, 2);
});

test("schedule alarm reconciliation retries a transient browser API failure", async () => {
  const harness = createHarness({
    storage: { lensSchedules: [{ lensId: "lens_work", enabled: true, days: [1], start: "09:00", end: "17:00" }] },
  });
  const originalCreate = harness.browser.alarms.create;
  let attempts = 0;
  harness.browser.alarms.create = async (...args) => {
    attempts += 1;
    if (attempts === 1) {
      throw new Error("temporary alarm failure");
    }
    return originalCreate(...args);
  };
  await settle();

  const retry = [...harness.timers.entries()].find(([, timer]) => timer.delay === 1000);
  assert.ok(retry, "a bounded alarm retry is scheduled");
  harness.runTimer(retry[0]);
  await waitFor(() => assert.equal(attempts, 2));
  assert.ok(harness.alarms.some((alarm) => alarm.name === "lens-schedule-tick"));
});

test("closing a window retires its proposal generation entry", async () => {
  const harness = createHarness();
  await settle();
  harness.context.currentProposalGen(42);
  assert.equal(vm.runInContext("proposalGenByWindow.has(42)", harness.context), true);
  await harness.fireWindowRemoved(42);
  assert.equal(vm.runInContext("proposalGenByWindow.has(42)", harness.context), false);
});

test("failed tab-search moves return their refreshed list and explicit partial failure", async () => {
  const harness = createHarness({
    tabs: [
      { id: 1, windowId: 1, index: 0, url: "https://one.test" },
      { id: 2, windowId: 1, index: 1, url: "https://two.test" },
    ],
  });
  const realMove = harness.browser.tabs.move;
  harness.browser.tabs.move = async () => {
    throw new Error("second move failed");
  };

  const newWindow = await harness.context.moveTabsToNewWindow([1, 2]);
  assert.deepEqual([...newWindow.moved], [1]);
  assert.deepEqual([...newWindow.failed], [2]);
  assert.equal(newWindow.error, "move_failed");
  assert.ok(Array.isArray(newWindow.list));

  harness.browser.tabs.move = realMove;
  harness.browser.tabs.group = async () => {
    throw new Error("membership failed");
  };
  const reordered = await harness.context.moveTabsFromSearch([2], 1, 1, true, 99);
  assert.equal(reordered.error, "membership_failed");
  assert.deepEqual([...reordered.failed], [2]);
  assert.ok(Array.isArray(reordered.list));
});

test("failed container source removal removes the replacement and reports the partial failure", async () => {
  const harness = createHarness({
    containers: [{ cookieStoreId: "firefox-container-work", name: "Work" }],
    tabs: [{ id: 1, windowId: 1, index: 0, url: "https://one.test" }],
  });
  const realRemove = harness.browser.tabs.remove;
  harness.browser.tabs.remove = async (id) => {
    if (id === 1) throw new Error("source removal failed");
    return realRemove(id);
  };

  const result = await harness.context.moveTabsToContainerFromSearch([1], "firefox-container-work");
  assert.equal(result.error, "container_move_failed");
  assert.deepEqual([...result.failed], [1]);
  assert.equal(harness.tabState.filter((tab) => tab.url === "https://one.test").length, 1);
  assert.ok(Array.isArray(result.list));
});

test("activation history changes only after a successful view activation", async () => {
  const harness = createHarness({
    storage: {
      activeView: { kind: "all" },
      lastActivation: { trigger: "manual", at: 1 },
      focusSessionHistory: [],
      lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }])],
    },
    groups: [
      { id: 1, title: "Work", collapsed: true },
      { id: 2, title: "Other", collapsed: false },
    ],
    tabs: [
      { id: 1, groupId: 1, active: false, failActivate: true, url: "https://work.test" },
      { id: 2, groupId: 2, active: true, url: "https://other.test" },
    ],
  });

  assert.equal(await harness.context.activateView({ kind: "lens", lensId: "lens_work" }), false);
  assert.deepEqual(harness.storageData.focusSessionHistory, []);
  harness.tabState[0].failActivate = false;
  assert.equal(await harness.context.activateView({ kind: "lens", lensId: "lens_work" }), true);
  assert.equal(harness.storageData.focusSessionHistory.length, 1);
  assert.deepEqual(harness.storageData.focusSessionHistory[0].view, { kind: "all" });
});

test("parsed bus frames with a data field are not parsed again", async () => {
  const harness = createHarness();
  await harness.context.handleMessage({
    type: "focus",
    data: { not: "json" },
    payload: { focus: null },
  });
  assert.equal(
    harness.context.tryResolveGroupingResponse({ type: "groupTabsResult", id: "unknown", data: { not: "json" } }),
    true,
  );
});

test("non-quota Firefox Sync failures record a durable diagnostic", async () => {
  const harness = createHarness({ storageSync: {} });
  harness.browser.storage.sync.get = async () => {
    throw new Error("sync offline");
  };
  harness.browser.storage.sync.set = async () => {
    throw new Error("sync offline");
  };
  harness.browser.storage.sync.remove = async () => {
    throw new Error("sync offline");
  };

  assert.equal(await harness.context.safeSyncGet("lensOrder"), null);
  assert.equal(await harness.context.safeSyncSet({ lensOrder: { ids: [] } }), false);
  assert.equal(await harness.context.safeSyncRemove(["lens/removed"]), false);
  await settle();
  assert.equal(harness.storageData.syncLastError, "sync offline");
});

test("view activation and tab grouping share the per-window grouping lock", async () => {
  const harness = createHarness({
    deferFirstGroupUpdate: true,
    storage: { lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }])] },
    groups: [
      { id: 1, windowId: 1, title: "Work", collapsed: true },
      { id: 2, windowId: 1, title: "Other", collapsed: false },
    ],
    tabs: [
      { id: 1, windowId: 1, groupId: 1, active: false, url: "https://work.test" },
      { id: 2, windowId: 1, groupId: 2, active: true, url: "https://other.test" },
      { id: 3, windowId: 1, groupId: -1, active: false, url: "https://ungrouped.test" },
    ],
  });
  const activation = harness.context.activateView({ kind: "lens", lensId: "lens_work" });
  await waitFor(() => assert.equal(harness.firstGroupUpdate.started, true));
  const grouping = harness.context.applyTabGrouping([{ topic: "Later", tabs: [{ id: 3 }] }], 1);
  await settle();
  assert.equal(harness.groupCreations.length, 0);

  harness.firstGroupUpdate.resolve();
  await Promise.all([activation, grouping]);
  assert.equal(harness.groupCreations.length, 1);
});

test("websocket reconnect backoff resets only after authentication succeeds", async () => {
  const harness = createHarness({ storage: { busToken: BUS_TOKEN } });
  await settle();
  vm.runInContext("reconnectDelay = 8000", harness.context);
  harness.sockets[0].onopen();
  assert.equal(vm.runInContext("reconnectDelay", harness.context), 8000);

  await authenticateBus(harness, BUS_TOKEN);
  assert.equal(vm.runInContext("reconnectDelay", harness.context), 1000);
});

test("an inbound sync apply does not echo back as a local push (3b586941)", async () => {
  const localLens = { ...lens("lens_sync", "Local", [{ type: "title", value: "Local" }]), updatedAt: 1000 };
  const harness = createHarness({
    storage: { syncLenses: true, lenses: [localLens], lensSyncMeta: { lensOrderUpdatedAt: 1000, prefsUpdatedAt: 0 } },
    storageSync: { lensOrder: { ids: ["lens_sync"], updatedAt: 1000 } },
  });
  // Let the startup reconcile (pull + full push) settle before measuring, so a
  // later write can only come from the inbound apply we are about to trigger.
  await waitFor(() => assert.ok(harness.syncSets.length > 0));
  await settle();
  harness.syncSets.length = 0;

  await harness.browser.storage.sync.set({
    "lens/lens_sync": { lens: { ...localLens, name: "Remote newer", updatedAt: 2000 }, schedule: null },
  });
  // Drop the remote write itself; only a background push may appear after this.
  harness.syncSets.length = 0;
  await waitFor(() => assert.equal(harness.storageData.lenses[0].name, "Remote newer"));
  await settle();

  // The applied snapshot must not be mistaken for a local edit: no debounced
  // push may be queued and the local sync timestamps must stay untouched.
  const pushTimer = [...harness.timers.entries()].find(([, entry]) => entry.delay === 2000);
  assert.equal(pushTimer, undefined, "no push is scheduled for our own inbound write");
  assert.equal(harness.storageData.lensSyncMeta.lensOrderUpdatedAt, 1000);
  assert.deepEqual(harness.syncSets, []);
});

test("sync deletion of the active lens resets the view to All groups (93bdb2ad)", async () => {
  const localLens = { ...lens("lens_gone", "Gone", [{ type: "title", value: "Work" }]), updatedAt: 1000 };
  const harness = createHarness({
    storage: {
      syncLenses: true,
      lenses: [localLens],
      lensSyncMeta: { lensOrderUpdatedAt: 1000 },
      activeView: { kind: "lens", lensId: "lens_gone" },
      automationFallback: { kind: "lens", lensId: "lens_gone" },
      lastActivation: { trigger: "manual", at: 1000 },
    },
    storageSync: { lensOrder: { ids: ["lens_gone"], updatedAt: 1000 } },
    ...twoGroups(),
  });
  await settle();

  await harness.browser.storage.sync.set({ lensOrder: { ids: [], updatedAt: 5000 } });
  await waitFor(() => assert.deepEqual(harness.storageData.lenses, []));
  await waitFor(() => assert.deepEqual(harness.storageData.activeView, { kind: "all" }));
  assert.deepEqual(harness.storageData.automationFallback, { kind: "all" });
  // The groups the removed lens had collapsed are expanded again.
  await waitFor(() => assert.ok(harness.groupState.every((group) => group.collapsed === false)));
});

test("a failed Sync inventory read keeps the full push pending (63c00190)", async () => {
  const localLens = lens("lens_sync", "Sync me", [{ type: "title", value: "Sync" }]);
  const harness = createHarness({
    storage: { syncLenses: true, lenses: [localLens] },
    storageSync: { "lens/lens_stale": { lens: { ...localLens, id: "lens_stale" }, schedule: null } },
  });
  await settle();

  const realGet = harness.browser.storage.sync.get;
  let failFullReads = true;
  harness.browser.storage.sync.get = async (keys) => {
    if ((keys === null || keys === undefined) && failFullReads) {
      throw new Error("sync read failed");
    }
    return realGet(keys);
  };

  vm.runInContext("pendingLensSyncAll = true;", harness.context);
  await vm.runInContext("pushLensSync()", harness.context);
  await settle();

  // The stale remote lens was never enumerated, so the full-push intent must
  // survive and a retry must be scheduled.
  assert.equal(vm.runInContext("pendingLensSyncAll", harness.context), true);
  assert.ok(harness.storageData.syncLastError, "the read failure stays visible");
  const retryTimer = [...harness.timers.entries()].find(([, entry]) => entry.delay === 2000);
  assert.ok(retryTimer, "a retry push is scheduled after the failed inventory read");

  failFullReads = false;
  harness.runTimer(retryTimer[0]);
  await waitFor(() => assert.ok(harness.syncRemoves.flat().includes("lens/lens_stale")));
});

test("a failed inbound sync apply is retried and blocks a stale local push (64174698)", async () => {
  const localLens = { ...lens("lens_sync", "Local", [{ type: "title", value: "Local" }]), updatedAt: 1000 };
  const harness = createHarness({
    storage: { syncLenses: true, lenses: [localLens], lensSyncMeta: { lensOrderUpdatedAt: 1000 } },
    storageSync: { lensOrder: { ids: ["lens_sync"], updatedAt: 1000 } },
  });
  await settle();
  harness.syncSets.length = 0;

  const realSet = harness.browser.storage.local.set;
  let failInboundWrite = true;
  harness.browser.storage.local.set = async (values) => {
    if (values.lenses && failInboundWrite) {
      failInboundWrite = false;
      throw new Error("local storage full");
    }
    return realSet(values);
  };

  await harness.browser.storage.sync.set({
    "lens/lens_sync": { lens: { ...localLens, name: "Remote newer", updatedAt: 2000 }, schedule: null },
  });
  await settle();

  assert.equal(harness.storageData.lenses[0].name, "Local", "the failed apply left local state alone");
  assert.ok(harness.storageData.syncLastError, "the apply failure is durable and visible");
  const retryTimer = [...harness.timers.entries()].find(([, entry]) => entry.delay === 5000);
  assert.ok(retryTimer, "the inbound apply is retried");

  harness.runTimer(retryTimer[0]);
  await waitFor(() => assert.equal(harness.storageData.lenses[0].name, "Remote newer"));
});

test("impossible schedule clock times fall back instead of matching (173a2668)", async () => {
  const { context } = createHarness();
  const normalized = clone(context.normalizeLensSchedules([
    { lensId: "lens_a", enabled: true, days: [], start: "24:00", end: "25:00" },
    { lensId: "lens_b", enabled: true, days: [], start: "09:60", end: "99:99" },
    { lensId: "lens_c", enabled: true, days: [], start: "23:59", end: "00:30" },
  ]));
  assert.deepEqual(
    normalized.map((schedule) => [schedule.start, schedule.end]),
    [["09:00", "17:00"], ["09:00", "17:00"], ["23:59", "00:30"]],
  );
});

test("an overnight schedule still matches after midnight on a restricted day (59eaaf8c)", async () => {
  const harness = createHarness({
    storage: {
      lenses: [lens("lens_night", "Night", [{ type: "title", value: "Work" }])],
      // days:[1] is Monday; the window opens Monday 22:00 and closes Tuesday 02:00.
      lensSchedules: [{ lensId: "lens_night", enabled: true, days: [1], start: "22:00", end: "02:00" }],
      lastActivation: { trigger: "manual", at: new Date("2026-06-29T12:00:00").getTime() },
    },
    ...twoGroups(),
  });
  await settle();

  // Tuesday 01:00 is the tail of Monday's window.
  await harness.context.handleScheduleTick(new Date("2026-06-30T01:00:00"));
  assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_night" });
  assert.equal(harness.storageData.lastActivation.trigger, "schedule");

  const later = createHarness({
    storage: {
      lenses: [lens("lens_night", "Night", [{ type: "title", value: "Work" }])],
      lensSchedules: [{ lensId: "lens_night", enabled: true, days: [1], start: "22:00", end: "02:00" }],
      lastActivation: { trigger: "manual", at: new Date("2026-06-30T12:00:00").getTime() },
    },
    ...twoGroups(),
  });
  await settle();
  // Tuesday 23:00 opens no window: Tuesday is not a selected start day.
  await later.context.handleScheduleTick(new Date("2026-06-30T23:00:00"));
  assert.equal(later.storageData.lastActivation.trigger, "manual");
});

test("a malformed calendar envelope keeps the calendar-owned view (fcbd63fb)", async () => {
  const start = "2026-07-07T13:00:00.000Z";
  const event = { id: "evt-malformed", title: "Calendar Sync", start };
  const harness = createHarness({
    storage: {
      busToken: BUS_TOKEN,
      automationFallback: { kind: "all" },
      lenses: [lens("lens_calendar", "Calendar", [{ type: "title", value: "Calendar" }], [], ["Calendar Sync"])],
    },
    groups: [
      { id: 1, title: "Calendar", collapsed: true },
      { id: 2, title: "Other", collapsed: false },
    ],
    tabs: [
      { id: 10, groupId: 1, active: false },
      { id: 20, groupId: 2, active: false },
    ],
  });
  await settle();
  const socket = await authenticatedBusSocket(harness);

  await sendSocketFrame(socket, { type: "calendarEvents", schemaVersion: 1, payload: { events: [event] } });
  await waitFor(() => assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_calendar" }));

  // A frame without a usable events array is not "no events are active".
  await sendSocketFrame(socket, { type: "calendarEvents", schemaVersion: 1, payload: {} });
  await settle();
  assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_calendar" });
  assert.equal(harness.storageData.lastAppliedCalendarTriggerId, "evt-malformed|" + start);

  // An explicit empty array still means the event is gone.
  await sendSocketFrame(socket, { type: "calendarEvents", schemaVersion: 1, payload: { events: [] } });
  await waitFor(() => assert.deepEqual(harness.storageData.activeView, { kind: "all" }));
  assert.equal(harness.storageData.lastAppliedCalendarTriggerId, null);
});

test("a calendar event retitled out of its pattern releases ownership (b894af88)", async () => {
  const start = "2026-07-07T13:00:00.000Z";
  const harness = createHarness({
    storage: {
      busToken: BUS_TOKEN,
      automationFallback: { kind: "all" },
      lenses: [lens("lens_calendar", "Calendar", [{ type: "title", value: "Calendar" }], [], ["Calendar Sync"])],
    },
    groups: [
      { id: 1, title: "Calendar", collapsed: true },
      { id: 2, title: "Other", collapsed: false },
    ],
    tabs: [
      { id: 10, groupId: 1, active: false },
      { id: 20, groupId: 2, active: false },
    ],
  });
  await settle();
  const socket = await authenticatedBusSocket(harness);

  await sendSocketFrame(socket, {
    type: "calendarEvents",
    schemaVersion: 1,
    payload: { events: [{ id: "evt-retitled", title: "Calendar Sync", start }] },
  });
  await waitFor(() => assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_calendar" }));

  // Same id and start, but the title no longer matches any lens pattern.
  await sendSocketFrame(socket, {
    type: "calendarEvents",
    schemaVersion: 1,
    payload: { events: [{ id: "evt-retitled", title: "Dentist", start }] },
  });
  await waitFor(() => assert.deepEqual(harness.storageData.activeView, { kind: "all" }));
  assert.equal(harness.storageData.lastAppliedCalendarTriggerId, null);
});

test("a failed ownership marker write still leaves automation recoverable (8a250827)", async () => {
  const harness = createHarness({
    storage: {
      lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }], ["focus.work"])],
      automationFallback: { kind: "all" },
    },
    ...twoGroups(),
  });
  await settle();

  const realSet = harness.browser.storage.local.set;
  let failMarkerWrites = 2;
  harness.browser.storage.local.set = async (values) => {
    if (Object.prototype.hasOwnProperty.call(values, "lastAppliedAppleFocusId") && failMarkerWrites > 0) {
      failMarkerWrites -= 1;
      throw new Error("storage unavailable");
    }
    return realSet(values);
  };

  await harness.context.handleAppleFocus("focus.work");
  await settle();

  // The activation itself must stand: the marker write is best-effort.
  assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_work" });
  assert.ok(harness.consoleErrors.some((args) => String(args[0]).includes("marker write failed")));

  // Once storage recovers, the next envelope records ownership again.
  await harness.context.handleAppleFocus("focus.work");
  await settle();
  assert.equal(harness.storageData.lastAppliedAppleFocusId, "focus.work");
});

test("deleting a lens removes its schedule and retires the alarm (dcd248ad)", async () => {
  const harness = createHarness({
    storage: {
      lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }])],
      lensSchedules: [{ lensId: "lens_work", enabled: true, days: [], start: "09:00", end: "17:00" }],
    },
    ...twoGroups(),
  });
  await waitFor(() => assert.ok(harness.alarms.some((alarm) => alarm.name === "lens-schedule-tick")));

  const result = await harness.request({ type: "lens-delete", lensId: "lens_work" });
  assert.equal(result.ok, true);
  await settle();

  assert.deepEqual(harness.storageData.lensSchedules, []);
  await waitFor(() => assert.ok(harness.clearedAlarms.includes("lens-schedule-tick")));

  // The orphan can no longer drive a tick.
  await harness.context.handleScheduleTick(new Date("2026-06-29T10:00:00"));
  assert.equal(harness.storageData.lastActivation, undefined);
});

test("a failed unmapped-marker cleanup still reports the Focus binding as saved (e2551110)", async () => {
  const harness = createHarness({
    storage: {
      lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }])],
      unmappedFocusId: "focus.work",
    },
  });
  await settle();
  harness.browser.notifications.clear = async () => { throw new Error("notification gone"); };

  const result = await harness.request({ type: "lens-link-focus", lensId: "lens_work", focusId: "focus.work" });

  assert.equal(result.ok, true);
  assert.equal(result.cleanupFailed, true);
  assert.deepEqual(harness.storageData.lenses[0].triggers.appleFocusIds, ["focus.work"]);
});

test("reconnect alarm failures are logged, not unhandled (7a11c4db)", async () => {
  const harness = createHarness({ storage: {} });
  await settle();
  harness.browser.alarms.create = () => Promise.reject(new Error("alarms unavailable"));
  harness.browser.alarms.clear = () => Promise.reject(new Error("alarms unavailable"));

  harness.context.scheduleReconnect();
  await settle();

  assert.ok(harness.consoleErrors.some((args) => String(args[0]).includes("Reconnect alarm create failed")));
  assert.ok(harness.consoleErrors.some((args) => String(args[0]).includes("Reconnect alarm clear failed")));
});

test("notification action failures are caught instead of rejecting (b327c300)", async () => {
  const harness = createHarness({ storage: {} });
  await settle();
  harness.browser.runtime.openOptionsPage = () => Promise.reject(new Error("no options page"));
  harness.browser.notifications.clear = () => Promise.reject(new Error("already dismissed"));

  for (const listener of harness.clickedListeners) {
    listener("focus-unmapped-current");
  }
  await settle();

  assert.ok(harness.consoleErrors.some((args) => String(args[0]).includes("Opening options from notification failed")));
  assert.ok(harness.consoleErrors.some((args) => String(args[0]).includes("Notification clear failed")));
});

test("session window-state retries are bounded instead of looping forever (4c7644ba)", async () => {
  const harness = createHarness({
    storage: { lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }])] },
    ...twoGroups(),
    sessionData: {},
  });
  await settle();
  harness.browser.storage.session.set = async () => { throw new Error("session storage unavailable"); };

  await harness.request({ type: "window-profile-set", windowId: 1, profile: { kind: "ignore" } });
  await settle();

  let retries = 0;
  for (let i = 0; i < 12; i += 1) {
    const timer = [...harness.timers.entries()].find(([, entry]) => entry.delay % 1000 === 0 && entry.delay <= 5000);
    if (!timer) break;
    retries += 1;
    harness.runTimer(timer[0]);
    await settle();
  }

  assert.ok(retries <= 5, `retries stay bounded (saw ${retries})`);
  assert.equal([...harness.timers.values()].some((entry) => entry.delay <= 5000 && entry.delay % 1000 === 0), false);
  assert.ok(harness.consoleErrors.some((args) => String(args[0]).includes("Session window state save abandoned")));
});

test("lens-state savedIn honors container selectors (f8362300)", async () => {
  const harness = createHarness({
    storage: {
      lenses: [lens("lens_shop", "Shopping", [{ type: "container", value: "Shopping" }])],
    },
    groups: [
      { id: 1, windowId: 1, title: "Deals", color: "blue", collapsed: false },
      { id: 2, windowId: 1, title: "Other", color: "red", collapsed: false },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, cookieStoreId: "firefox-container-3", active: true },
      { id: 20, windowId: 1, groupId: 2, cookieStoreId: "firefox-default", active: false },
    ],
    containers: [{ name: "Shopping", cookieStoreId: "firefox-container-3", icon: "cart", color: "pink" }],
  });
  await settle();

  const state = await harness.request({ type: "lens-state", windowId: 1 });
  assert.deepEqual(state.currentGroups.find((group) => group.title === "Deals").savedIn, ["Shopping"]);
  assert.deepEqual(state.currentGroups.find((group) => group.title === "Other").savedIn, []);
});

test("a failed group-list query aborts grouping instead of duplicating (bf89760a)", async () => {
  const harness = createHarness({
    storage: { aiGroupingEnabled: true },
    tabs: [
      { id: 10, windowId: 1, url: "https://a.com", title: "Alpha", groupId: -1 },
      { id: 11, windowId: 1, url: "https://b.com", title: "Beta", groupId: -1 },
    ],
  });
  await settle();
  harness.browser.tabGroups.query = async () => { throw new Error("tabGroups unavailable"); };

  const result = await harness.request({
    type: "ai-group-apply",
    windowId: 1,
    groups: [{ topic: "Work", color: "blue", tabs: [{ id: 10 }, { id: 11 }] }],
  });

  assert.equal(result.ok, false);
  assert.equal(result.error, "group_lookup_failed");
  assert.deepEqual(harness.groupCreations, []);
});

test("a failed group metadata update reports the orphan instead of silently retrying (7b05b794)", async () => {
  const harness = createHarness({
    storage: { aiGroupingEnabled: true },
    tabs: [
      { id: 10, windowId: 1, url: "https://a.com", title: "Alpha", groupId: -1 },
      { id: 11, windowId: 1, url: "https://b.com", title: "Beta", groupId: -1 },
    ],
  });
  await settle();
  let updateAttempts = 0;
  harness.browser.tabGroups.update = async () => {
    updateAttempts += 1;
    throw new Error("group vanished");
  };

  const result = await harness.request({
    type: "ai-group-apply",
    windowId: 1,
    groups: [{ topic: "Work", color: "blue", tabs: [{ id: 10 }, { id: 11 }] }],
  });

  assert.equal(result.ok, false);
  assert.deepEqual(clone(result.failures), ["Work"]);
  assert.equal(updateAttempts, 2, "the metadata update is retried once before failing");
  assert.ok(harness.consoleErrors.some((args) => String(args[0]).includes("group left untitled")));
});

test("a failed pin-to-lens write keeps the applied grouping successful (c6796e62)", async () => {
  const harness = createHarness({
    storage: {
      aiGroupingEnabled: true,
      aiPinToFocus: true,
      activeView: { kind: "lens", lensId: "lens_work" },
      lenses: [lens("lens_work", "Work", [{ type: "title", value: "Existing" }])],
    },
    tabs: [
      { id: 10, windowId: 1, url: "https://a.com", title: "Alpha", groupId: -1 },
      { id: 11, windowId: 1, url: "https://b.com", title: "Beta", groupId: -1 },
    ],
  });
  await settle();
  const realSet = harness.browser.storage.local.set;
  harness.browser.storage.local.set = async (values) => {
    if (Object.prototype.hasOwnProperty.call(values, "lenses")) {
      throw new Error("storage full");
    }
    return realSet(values);
  };

  const result = await harness.request({
    type: "ai-group-apply",
    windowId: 1,
    groups: [{ topic: "Research", color: "blue", tabs: [{ id: 10 }, { id: 11 }] }],
  });

  assert.equal(result.ok, true);
  assert.deepEqual(clone(result.applied), ["Research"]);
  assert.equal(result.pinFailed, true);
  assert.equal(harness.groupCreations.length, 1);
  // The applied proposal is still invalidated.
  const state = await harness.request({ type: "ai-group-state", windowId: 1 });
  assert.equal(state.proposal, null);
});

test("a diagnostics-clear failure does not fail a computed AI preview (6cd261fa)", async () => {
  const harness = createHarness({
    storage: {
      aiGroupingEnabled: true,
      aiProvider: { kind: "custom", baseURL: "https://api.example.com/v1", model: "m1", apiKey: "sk-1" },
    },
    tabs: [
      { id: 10, windowId: 1, url: "https://a.com", title: "Alpha", groupId: -1 },
      { id: 11, windowId: 1, url: "https://b.com", title: "Beta", groupId: -1 },
    ],
    fetchHandler: async () => chatCompletion([{ topic: "Work", tabIndices: [0, 1] }]),
  });
  await settle();
  const realSet = harness.browser.storage.local.set;
  harness.browser.storage.local.set = async (values) => {
    if (Object.prototype.hasOwnProperty.call(values, "lastError") && values.lastError === null) {
      throw new Error("storage full");
    }
    return realSet(values);
  };

  const result = await harness.request({ type: "ai-group-preview", windowId: 1 });
  assert.equal(result.ok, true);
  assert.equal(result.groups.length, 1);

  // The proposal is still cached for the reopened popup.
  const state = await harness.request({ type: "ai-group-state", windowId: 1 });
  assert.ok(state.proposal, "the computed proposal survives a diagnostics failure");
});

test("an apply that finds no groupable tabs drops the cached proposal (9a4b808d)", async () => {
  const harness = createHarness({
    storage: {
      aiGroupingEnabled: true,
      aiProvider: { kind: "custom", baseURL: "https://api.example.com/v1", model: "m1", apiKey: "sk-1" },
    },
    tabs: [
      { id: 10, windowId: 1, url: "https://a.com", title: "Alpha", groupId: -1 },
      { id: 11, windowId: 1, url: "https://b.com", title: "Beta", groupId: -1 },
    ],
    fetchHandler: async () => chatCompletion([{ topic: "Work", tabIndices: [0, 1] }]),
  });
  await settle();

  await harness.request({ type: "ai-group-preview", windowId: 1 });
  assert.ok((await harness.request({ type: "ai-group-state", windowId: 1 })).proposal);

  // Everything the proposal referenced got grouped by hand in the meantime.
  for (const tab of harness.tabState) { tab.groupId = 9; }
  const applied = await harness.request({
    type: "ai-group-apply",
    windowId: 1,
    groups: [{ topic: "Work", color: "blue", tabs: [{ id: 10 }, { id: 11 }] }],
  });
  assert.equal(applied.error, "no_groups");

  const state = await harness.request({ type: "ai-group-state", windowId: 1 });
  assert.equal(state.proposal, null, "a stale proposal is not offered again");
});

test("auto-group disabled mid-compute does not group afterwards (fd8ced7e)", async () => {
  const gate = deferred();
  const harness = autoGroupHarness({
    fetchHandler: async () => {
      gate.started = true;
      await gate.promise;
      return chatCompletion([{ topic: "Work", tabIndices: [0, 1] }]);
    },
  });
  await settle();

  await harness.fireTabCreated({ windowId: 1 });
  const entry = findDebounceTimer(harness);
  assert.ok(entry, "debounce timer scheduled");
  harness.runTimer(entry[0]);
  await waitFor(() => assert.equal(gate.started, true));

  await harness.browser.storage.local.set({ aiAutoGroup: false });
  await settle();
  gate.resolve();
  await settle();

  assert.deepEqual(harness.groupCreations, [], "the opt-out aborts the pending commit");
});

test("closing a window mid-compute cancels the auto-group commit (9ad38354)", async () => {
  const gate = deferred();
  const harness = autoGroupHarness({
    fetchHandler: async () => {
      gate.started = true;
      await gate.promise;
      return chatCompletion([{ topic: "Work", tabIndices: [0, 1] }]);
    },
  });
  await settle();

  await harness.fireTabCreated({ windowId: 1 });
  const entry = findDebounceTimer(harness);
  harness.runTimer(entry[0]);
  await waitFor(() => assert.equal(gate.started, true));

  await harness.fireWindowRemoved(1);
  gate.resolve();
  await settle();

  assert.deepEqual(harness.groupCreations, [], "no commit lands in a closed window");
});

test("closing a window clears its auto-group cooldown timer (7c8cc2b1)", async () => {
  const harness = autoGroupHarness();
  await settle();

  await harness.fireTabCreated({ windowId: 1 });
  const entry = findDebounceTimer(harness);
  harness.runTimer(entry[0]);
  await waitFor(() => assert.ok(harness.groupCreations.length >= 1));
  assert.ok([...harness.timers.values()].some((timer) => timer.delay === 30000), "cooldown timer armed");

  await harness.fireWindowRemoved(1);
  assert.equal(
    [...harness.timers.values()].some((timer) => timer.delay === 30000),
    false,
    "the cooldown timer is cancelled with the window",
  );
});

test("cloud tab indices must be exact integers (de6b9e3f)", () => {
  const { context } = createHarness();
  assert.deepEqual(
    clone(context.parseGroupsFromContent('{"groups":[{"topic":"A","tabIndices":["1abc","2.9"," 3 ","-1",4]}]}')),
    [{ topic: "A", tabIndices: [3, -1, 4] }],
  );
});

test("createTabGroup accepts an opaque requestId instead of dropping it (527791e2)", async () => {
  const harness = createHarness({
    storage: { busToken: BUS_TOKEN },
    tabs: [{ id: 10, windowId: 1, url: "https://valid.test/", groupId: -1 }],
  });
  await settle();
  const socket = await authenticatedCreateTabGroupSocket(harness);

  await sendCreateTabGroupEnvelope(socket, createTabGroupPayload({
    requestId: "3f8c1e6a-2b4d-4c8e-9a11-5d6f7e8a9b0c",
    match: { urls: ["https://valid.test/"] },
  }));

  const result = lastCreateTabGroupResultPayload(harness);
  assert.equal(result.requestId, "3f8c1e6a-2b4d-4c8e-9a11-5d6f7e8a9b0c");
  assert.equal(result.ok, true);
  assert.equal(harness.groupCreations.length, 1);
});

test("a createTabGroup dropped by bus backpressure gets a busy result (a68c5669)", async () => {
  const harness = createHarness({
    storage: { busToken: BUS_TOKEN },
    tabs: [{ id: 10, windowId: 1, url: "https://valid.test/", groupId: -1 }],
  });
  await settle();
  const socket = await authenticatedCreateTabGroupSocket(harness);
  harness.sentMessages.length = 0;

  // Saturate the inbound bus queue.
  vm.runInContext("pendingBusWork = MAX_PENDING_BUS_WORK;", harness.context);

  await sendCreateTabGroupEnvelope(socket, createTabGroupPayload({
    requestId: "55555555555555555555555555555555",
    match: { urls: ["https://valid.test/"] },
  }));
  await settle();

  const result = lastCreateTabGroupResultPayload(harness);
  assert.equal(result.requestId, "55555555555555555555555555555555");
  assert.equal(result.ok, false);
  assert.equal(result.error, "busy");
  assert.equal(harness.groupCreations.length, 0);
});

test("createTabGroup fails closed when normal windows cannot be enumerated (13541c69)", async () => {
  const harness = createHarness({
    storage: { busToken: BUS_TOKEN },
    tabs: [{ id: 10, windowId: 1, url: "https://valid.test/", groupId: -1 }],
  });
  await settle();
  const socket = await authenticatedCreateTabGroupSocket(harness);
  harness.browser.windows.getAll = async () => { throw new Error("windows unavailable"); };

  await sendCreateTabGroupEnvelope(socket, createTabGroupPayload({
    requestId: "66666666666666666666666666666666",
    match: { urls: ["https://valid.test/"] },
  }));
  await settle();

  const result = lastCreateTabGroupResultPayload(harness);
  assert.equal(result.ok, false);
  assert.equal(result.error, "group_failed");
  assert.equal(harness.groupCreations.length, 0);
});

test("a failed window focus is not reported as a successful activation (4c78dafa)", async () => {
  const harness = createHarness({
    tabs: [
      { id: 10, windowId: 1, url: "https://a.com", title: "A", groupId: -1, active: true },
      { id: 20, windowId: 2, url: "https://b.com", title: "B", groupId: -1 },
    ],
  });
  await settle();
  harness.browser.windows.update = async () => { throw new Error("window gone"); };

  const result = await harness.request({ type: "tabsearch-activate", tabId: 20, windowId: 2 });
  assert.equal(result.ok, false);
  assert.equal(result.error, "window_focus_failed");
  assert.deepEqual(harness.tabUpdates, []);
});

test("bulk tab-search failures name the tabs that did not change (6e29eee6)", async () => {
  const harness = createHarness({
    tabs: [
      { id: 10, windowId: 1, url: "https://a.com", title: "A", groupId: 5, active: true },
      { id: 20, windowId: 1, url: "https://b.com", title: "B", groupId: 5 },
    ],
  });
  await settle();

  harness.browser.tabs.remove = async () => { throw new Error("cannot close"); };
  const closed = await harness.request({ type: "tabsearch-close-many", tabIds: [10, 20] });
  assert.equal(closed.ok, false);
  assert.equal(closed.error, "close_failed");
  assert.deepEqual(clone(closed.failed), [10, 20]);
  assert.ok(Array.isArray(closed.list));

  harness.browser.tabs.ungroup = async () => { throw new Error("cannot ungroup"); };
  const ungrouped = await harness.request({ type: "tabsearch-ungroup", tabIds: [10] });
  assert.equal(ungrouped.ok, false);
  assert.equal(ungrouped.error, "ungroup_failed");

  harness.browser.tabs.update = async () => { throw new Error("cannot pin"); };
  const pinned = await harness.request({ type: "tabsearch-set-pinned", tabIds: [10], pinned: true });
  assert.equal(pinned.ok, false);
  assert.equal(pinned.error, "pin_failed");

  harness.browser.tabs.discard = async () => { throw new Error("cannot discard"); };
  const discarded = await harness.request({ type: "tabsearch-discard", tabIds: [20] });
  assert.equal(discarded.ok, false);
  assert.equal(discarded.error, "discard_failed");
});

test("a positional drag waits for the per-window grouping lock (0663928d)", async () => {
  const harness = createHarness({
    tabs: [
      { id: 10, windowId: 1, url: "https://a.com", title: "A", groupId: -1, index: 0, active: true },
      { id: 20, windowId: 1, url: "https://b.com", title: "B", groupId: -1, index: 1 },
    ],
  });
  await settle();
  const moves = [];
  const realMove = harness.browser.tabs.move;
  harness.browser.tabs.move = async (ids, options) => {
    moves.push({ ids: clone(ids), options: clone(options) });
    return realMove(ids, options);
  };

  const gate = deferred();
  const lockHeld = vm.runInContext("withGroupingLock", harness.context)(1, async () => {
    gate.started = true;
    await gate.promise;
  });
  await waitFor(() => assert.equal(gate.started, true));

  const movePromise = harness.request({ type: "tabsearch-move", tabIds: [20], windowId: 1, anchorId: 10, placeAfter: false });
  await settle();
  assert.deepEqual(moves, [], "no move happens while the lock is held");

  gate.resolve();
  await lockHeld;
  await movePromise;
  assert.equal(moves.length, 1, "the move runs once the lock is released");
});

test("a cross-window drag selection is rejected before any move (91601b90)", async () => {
  const harness = createHarness({
    tabs: [
      { id: 10, windowId: 1, url: "https://a.com", title: "A", groupId: -1, index: 0, active: true },
      { id: 20, windowId: 1, url: "https://b.com", title: "B", groupId: -1, index: 1 },
      { id: 30, windowId: 2, url: "https://c.com", title: "C", groupId: -1, index: 0 },
    ],
  });
  await settle();
  const moves = [];
  harness.browser.tabs.move = async (ids, options) => {
    moves.push({ ids: clone(ids), options: clone(options) });
    return [];
  };

  const result = await harness.request({
    type: "tabsearch-move",
    tabIds: [20, 30],
    windowId: 1,
    anchorId: 10,
    placeAfter: true,
  });

  assert.equal(result.ok, false);
  assert.equal(result.error, "mixed_windows");
  assert.deepEqual(clone(result.failed), [30]);
  assert.deepEqual(moves, [], "nothing is moved for a mixed-window selection");
});

test("moving the active tab to a container keeps it focused (a0c5e264)", async () => {
  const harness = createHarness({
    tabs: [
      { id: 10, windowId: 1, url: "https://a.com", title: "A", groupId: -1, index: 0, active: true },
      { id: 20, windowId: 1, url: "https://b.com", title: "B", groupId: -1, index: 1, active: false },
    ],
    containers: [{ name: "Shopping", cookieStoreId: "firefox-container-3", icon: "cart", color: "pink" }],
  });
  await settle();

  await harness.request({ type: "tabsearch-move-container", tabIds: [10, 20], cookieStoreId: "firefox-container-3" });

  const replacements = harness.tabCreations.filter((created) => created.cookieStoreId === "firefox-container-3");
  assert.equal(replacements.length, 2);
  assert.equal(replacements.filter((created) => created.active === true).length, 1, "exactly one replacement takes focus");
  assert.equal(replacements[0].url, "https://a.com");
  assert.equal(replacements[0].active, true, "the replacement for the active tab keeps focus");
});

test("history dedupe keeps distinct ports and path case (b8954098)", () => {
  const { context } = createHarness();

  assert.notEqual(
    context.normalizeHistoryUrl("http://localhost:3000/app"),
    context.normalizeHistoryUrl("http://localhost:4000/app"),
  );
  assert.notEqual(
    context.normalizeHistoryUrl("https://example.com/Docs"),
    context.normalizeHistoryUrl("https://example.com/docs"),
  );
  // Scheme, www., trailing slash, and tracking params still collapse.
  assert.equal(
    context.normalizeHistoryUrl("http://www.youtube.com/"),
    context.normalizeHistoryUrl("https://youtube.com?utm_source=news"),
  );
});

test("openUrlFromSearch falls back to a new tab when the blank tab cannot navigate (5cd0f7e1)", async () => {
  const harness = createHarness({
    tabs: [{ id: 10, windowId: 1, url: "about:newtab", title: "", groupId: -1, active: true }],
  });
  await settle();
  harness.browser.tabs.update = async () => { throw new Error("cannot navigate" ); };

  const result = await harness.request({ type: "tabsearch-open-url", url: "https://example.com/" });
  assert.equal(result.ok, true);
  assert.ok(harness.tabCreations.some((created) => created.url === "https://example.com/"));
});

test("a blank tab that cannot be closed is reported, not hidden (898caf40)", async () => {
  const harness = createHarness({
    tabs: [{ id: 10, windowId: 1, url: "about:newtab", title: "", groupId: -1, active: true }],
    failTabMessage: true,
  });
  await settle();
  harness.browser.tabs.remove = async () => { throw new Error("cannot close"); };

  const result = await harness.request({ type: "open-tab-search" });
  await settle();
  assert.equal(result.ok, true);
  await waitFor(() => assert.ok(harness.tabCreations.some((created) => String(created.url).includes("tabsearch.html"))));
  await waitFor(() => assert.ok(harness.consoleErrors.some((args) => String(args[0]).includes("left the original blank tab open"))));
});

test("a fresh install opens the welcome page exactly once (f0333b03)", async () => {
  const harness = createHarness({ storage: {} });
  await settle();

  for (const listener of harness.installedListeners) {
    listener({ reason: "install" });
  }
  await waitFor(() => assert.ok(harness.tabCreations.some((created) => String(created.url).includes("onboarding.html"))));
  assert.equal(harness.storageData.onboardingSeen, true);

  // A second install event (event-page re-evaluation, reinstall race) must not
  // reopen the welcome tab.
  harness.tabCreations.length = 0;
  for (const listener of harness.installedListeners) {
    listener({ reason: "install" });
  }
  await settle();
  assert.deepEqual(harness.tabCreations, []);
});

test("an update never opens the welcome page (f0333b03)", async () => {
  const harness = createHarness({ storage: {} });
  await settle();

  for (const listener of harness.installedListeners) {
    listener({ reason: "update", previousVersion: "1.0.0" });
  }
  await settle();

  assert.deepEqual(harness.tabCreations, []);
  assert.equal(harness.storageData.onboardingSeen, undefined);
});

test("a failed welcome-page open does not retry forever (f0333b03)", async () => {
  const harness = createHarness({ storage: {} });
  await settle();
  harness.browser.tabs.create = async () => { throw new Error("no tab for you"); };

  for (const listener of harness.installedListeners) {
    listener({ reason: "install" });
  }
  await waitFor(() => assert.equal(harness.storageData.onboardingSeen, true));
  assert.ok(harness.consoleErrors.some((args) => String(args[0]).includes("Opening the welcome page failed")));
});

test("rich selectors use the same group membership for activation and savedIn", async () => {
  const harness = createHarness({
    storage: { lenses: [
      lens("blue", "Blue", [{ type: "color", value: "BLUE" }]),
      lens("host", "Code", [{ type: "urlHost", value: "GITHUB.COM" }]),
      lens("regex", "Tasks", [{ type: "regex", value: "^Project .*$" }]),
    ] },
    groups: [
      { id: 1, windowId: 1, title: "Project Alpha", color: "blue" },
      { id: 2, windowId: 1, title: "Code", color: "red" },
      { id: 3, windowId: 1, title: "Other", color: "grey" },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, url: "https://example.test/", active: true },
      { id: 11, windowId: 1, groupId: 2, url: "https://GITHUB.COM/repo" },
      { id: 12, windowId: 1, groupId: 3, url: "https://github.com.evil.test/github.com" },
    ],
  });
  await settle();
  const state = await harness.request({ type: "lens-state", windowId: 1 });
  assert.deepEqual(clone(state.currentGroups.map((group) => group.savedIn)), [["Blue", "Tasks"], ["Code"], []]);
  await harness.request({ type: "lens-activate", view: { kind: "lens", lensId: "host" } });
  assert.equal(harness.groupState.find((group) => group.id === 2).collapsed, false);
  assert.equal(harness.groupState.find((group) => group.id === 1).collapsed, true);
  await harness.request({ type: "lens-activate", windowId: 1,
    view: { kind: "transient", selectors: [{ type: "color", value: "grey" }] } });
  assert.equal(harness.groupState.find((group) => group.id === 3).collapsed, false);
  assert.equal(harness.groupState.find((group) => group.id === 2).collapsed, true);
});

test("unsafe regexes and non-host URLs cannot change a lens", async () => {
  const harness = createHarness({ storage: { lenses: [lens("a", "A", [])] } });
  await settle();
  for (const selector of [
    { type: "regex", value: "(a+)+$" },
    { type: "regex", value: "a|aa" },
    { type: "regex", value: ".*a.*" },
    { type: "regex", value: String.raw`a\1` },
    { type: "regex", value: "x".repeat(129) },
    { type: "urlHost", value: "https://github.com/path" },
  ]) {
    const result = await harness.request({ type: "lens-update", lensId: "a", patch: { groupSelectors: [selector] } });
    assert.equal(result.error, "invalid_selectors");
    assert.deepEqual(harness.storageData.lenses[0].groupSelectors, []);
  }
});

test("lens packs import atomically with fresh IDs and no automation or snapshot data", async () => {
  const harness = createHarness();
  await settle();
  const portable = { name: "Code", id: "old", groupSelectors: [{ type: "urlHost", value: "github.com" }],
    triggers: { appleFocusIds: ["private"], calendarPatterns: ["meeting"] }, snapshot: { tabs: ["private"] } };
  const result = await harness.request({ type: "lens-import",
    code: JSON.stringify({ tabloupeLensPack: 1, lenses: [portable, { ...portable, name: "Blue", groupSelectors: [{ type: "color", value: "blue" }] }] }) });
  assert.equal(result.ok, true);
  assert.equal(new Set(result.lenses.map((entry) => entry.id)).size, 2);
  assert.ok(result.lenses.every((entry) => entry.id !== "old"));
  assert.deepEqual(harness.storageData.lenses.map((entry) => entry.triggers), [
    { appleFocusIds: [], calendarPatterns: [] }, { appleFocusIds: [], calendarPatterns: [] },
  ]);
  assert.ok(harness.storageData.lenses.every((entry) => !Object.hasOwn(entry, "snapshot")));
  const before = clone(harness.storageData.lenses);
  const bad = await harness.request({ type: "lens-import",
    code: JSON.stringify({ tabloupeLensPack: 1, lenses: [portable, { name: "" }] }) });
  assert.equal(bad.ok, false);
  assert.deepEqual(harness.storageData.lenses, before);
});

test("snapshots restore missing safe URLs and merge groups without changing existing colors", async () => {
  const harness = createHarness({
    storage: { lenses: [lens("a", "Work", [{ type: "title", value: "Work" }])] },
    groups: [{ id: 1, windowId: 1, title: "Work", color: "blue" }],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, url: "https://example.test/open" },
      { id: 11, windowId: 1, groupId: 1, url: "https://example.test/closed" },
      { id: 12, windowId: 1, groupId: 1, url: "about:config" },
      { id: 13, windowId: 1, groupId: 1, url: "https://example.test/pinned", pinned: true },
    ],
  });
  await settle();
  const saved = await harness.request({ type: "lens-snapshot-save", lensId: "a", windowId: 1 });
  assert.equal(saved.ok, true);
  assert.deepEqual(clone(saved.snapshot.tabs.map((tab) => tab.url)), [
    "https://example.test/open", "https://example.test/closed", "https://example.test/pinned",
  ]);
  harness.tabState.splice(1);
  harness.groupState[0].color = "red";
  const restored = await harness.request({ type: "lens-snapshot-restore", lensId: "a", windowId: 1 });
  assert.deepEqual(clone(restored), { ok: true, restored: 2, skipped: 1 });
  assert.equal(harness.groupState[0].color, "red");
  assert.equal(harness.tabState.find((tab) => tab.url.endsWith("/closed")).groupId, 1);
  assert.equal(harness.tabState.find((tab) => tab.url.endsWith("/pinned")).pinned, true);
  const again = await harness.request({ type: "lens-snapshot-restore", lensId: "a", windowId: 1 });
  assert.deepEqual(clone(again), { ok: true, restored: 0, skipped: 3 });
});

test("snapshot restore keeps separate untitled groups selected by color", async () => {
  const harness = createHarness({
    storage: { lenses: [lens("a", "Blue groups", [{ type: "color", value: "blue" }])] },
    groups: [
      { id: 1, windowId: 1, title: "", color: "blue" },
      { id: 2, windowId: 1, title: "", color: "blue" },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, url: "https://example.test/one" },
      { id: 11, windowId: 1, groupId: 1, url: "https://example.test/two" },
      { id: 12, windowId: 1, groupId: 2, url: "https://example.test/three" },
    ],
  });
  await settle();
  await harness.request({ type: "lens-snapshot-save", lensId: "a", windowId: 1 });
  harness.tabState.length = 0;
  harness.groupState.length = 0;
  const result = await harness.request({ type: "lens-snapshot-restore", lensId: "a", windowId: 1 });
  assert.equal(result.ok, true);
  const [one, two, three] = ["one", "two", "three"].map((path) =>
    harness.tabState.find((tab) => tab.url === `https://example.test/${path}`));
  assert.equal(one.groupId, two.groupId);
  assert.notEqual(one.groupId, three.groupId);
  assert.equal(harness.groupState.length, 2);
  assert.ok(harness.groupState.every((group) => group.title === "" && group.color === "blue"));
});

test("a second snapshot restore does not duplicate tabs whose navigation is still pending", async () => {
  const harness = createHarness({
    storage: {
      lenses: [lens("pending", "Work", [{ type: "title", value: "Work" }])],
      lensTabSnapshots: { pending: { at: Date.now(), tabs: [{ title: "Document", url: "https://example.test/document", groupTitle: "Work", color: "blue", pinned: false }] } },
    },
  });
  await settle();
  const originalCreate = harness.context.browser.tabs.create;
  harness.context.browser.tabs.create = async (properties) => {
    const created = await originalCreate(properties);
    harness.tabState.find((tab) => tab.id === created.id).url = "about:blank";
    return { ...created, url: "about:blank", status: "loading" };
  };
  const first = await harness.request({ type: "lens-snapshot-restore", lensId: "pending", windowId: 1 });
  assert.equal(first.restored, 1);
  const second = await harness.request({ type: "lens-snapshot-restore", lensId: "pending", windowId: 1 });
  assert.deepEqual(clone(second), { ok: true, restored: 0, skipped: 1 });
});

test("snapshot restore reports partial group errors while retaining created tabs", async () => {
  const harness = createHarness({
    storage: {
      lenses: [lens("a", "Work", [])],
      lensTabSnapshots: { a: { at: 1, tabs: [
        { url: "https://example.test/a", groupTitle: "Work", color: "blue" },
        { url: "javascript:alert(1)", groupTitle: "Work" },
      ] } },
    },
  });
  await settle();
  harness.browser.tabs.group = async () => { throw new Error("group denied"); };
  const result = await harness.request({ type: "lens-snapshot-restore", lensId: "a", windowId: 1 });
  assert.equal(result.ok, false);
  assert.equal(result.error, "restore_partial");
  assert.equal(result.restored, 1);
  assert.deepEqual(harness.tabState.map((tab) => tab.url), ["https://example.test/a"]);
  assert.equal(result.failures[0].groupTitle, "Work");
});

test("snapshot storage evicts old lenses and refuses an oversized tab set", async () => {
  const old = Object.fromEntries(Array.from({ length: 50 }, (_, index) => [`old_${index}`, { at: index + 1, tabs: [] }]));
  const harness = createHarness({
    storage: { lenses: [lens("a", "Work", [{ type: "title", value: "Work" }])], lensTabSnapshots: old },
    groups: [{ id: 1, windowId: 1, title: "Work" }],
    tabs: [{ id: 10, windowId: 1, groupId: 1, url: "https://example.test/" }],
  });
  await settle();
  await harness.request({ type: "lens-snapshot-save", lensId: "a", windowId: 1 });
  assert.equal(Object.keys(harness.storageData.lensTabSnapshots).length, 50);
  assert.equal(harness.storageData.lensTabSnapshots.old_0, undefined);
  assert.equal(harness.storageData.lensTabSnapshots.a.tabs[0].url, "https://example.test/");
  const before = clone(harness.storageData.lensTabSnapshots);
  harness.tabState.push(...Array.from({ length: 200 }, (_, index) =>
    ({ id: 20 + index, windowId: 1, groupId: 1, url: `https://example.test/${index}` })));
  const tooLarge = await harness.request({ type: "lens-snapshot-save", lensId: "a", windowId: 1 });
  assert.equal(tooLarge.error, "snapshot_too_large");
  assert.deepEqual(harness.storageData.lensTabSnapshots, before);
});

test("timed focus persists alarm ownership, expires to the previous view, and records timed history", async () => {
  const harness = createHarness({ storage: { lenses: [lens("a", "A", [])], activeView: { kind: "all" } } });
  await settle();
  const started = await harness.request({ type: "lens-timed-start", lensId: "a", minutes: 1 });
  assert.equal(started.ok, true);
  assert.equal(harness.storageData.activeView.lensId, "a");
  assert.equal(harness.storageData.lastActivation.trigger, "timed");
  assert.equal(harness.alarms.findLast((alarm) => alarm.name === "lens-timed-end").config.when, started.session.endsAt);
  const resumed = createHarness({ storage: clone(harness.storageData) });
  await settle();
  assert.equal(resumed.alarms.findLast((alarm) => alarm.name === "lens-timed-end").config.when, started.session.endsAt);
  resumed.storageData.timedLensSession.endsAt = Date.now() - 1;
  await resumed.alarms.listener({ name: "lens-timed-end" });
  assert.deepEqual(resumed.storageData.activeView, { kind: "all" });
  assert.equal(resumed.storageData.timedLensSession, null);
  const history = resumed.storageData.focusSessionHistory;
  assert.equal(history.at(-1).trigger, "timed");
  assert.equal(history.at(-1).view.lensId, "a");
  assert.ok(history.at(-1).endedAt >= history.at(-1).startedAt);
});

test("manual and automation switches cancel timed ownership even when the lens remains the same", async () => {
  for (const trigger of ["manual", "calendar"]) {
    const harness = createHarness({ storage: { lenses: [lens("a", "A", [])], activeView: { kind: "all" } } });
    await settle();
    await harness.request({ type: "lens-timed-start", lensId: "a", minutes: 1 });
    await harness.context.activateView({ kind: "lens", lensId: "a" }, { trigger });
    assert.equal(harness.storageData.timedLensSession, null);
    await harness.alarms.listener({ name: "lens-timed-end" });
    assert.equal(harness.storageData.activeView.lensId, "a");
    assert.equal(harness.storageData.lastActivation.trigger, trigger);
    assert.equal(harness.storageData.focusSessionHistory.at(-1).trigger, "timed");
  }
});

test("explicit timed cancellation leaves the current lens visible and ends timed history", async () => {
  const harness = createHarness({ storage: { lenses: [lens("a", "A", [])] } });
  await settle();
  await harness.request({ type: "lens-timed-start", lensId: "a", minutes: 1 });
  const result = await harness.request({ type: "lens-timed-cancel" });
  assert.equal(result.ok, true);
  assert.equal(harness.storageData.activeView.lensId, "a");
  assert.equal(harness.storageData.timedLensSession, null);
  assert.equal(harness.storageData.focusSessionHistory.at(-1).trigger, "timed");
});


test("deleting a timed lens cancels the timer and records its completed span", async () => {
  const harness = createHarness({ storage: { lenses: [lens("a", "A", [])] } });
  await settle();
  await harness.request({ type: "lens-timed-start", lensId: "a", minutes: 1 });
  await harness.request({ type: "lens-delete", lensId: "a" });
  assert.deepEqual(harness.storageData.activeView, { kind: "all" });
  assert.equal(harness.storageData.timedLensSession, null);
  assert.equal(harness.storageData.focusSessionHistory.at(-1).trigger, "timed");
  assert.equal(harness.storageData.focusSessionHistory.at(-1).view.lensId, "a");
  await harness.alarms.listener({ name: "lens-timed-end" });
  assert.deepEqual(harness.storageData.activeView, { kind: "all" });
});

test("a failed legacy migration refuses lens writes until it completes (0197a974)", async () => {
  const harness = createHarness({
    storage: { [LEGACY_KEY]: { "com.apple.focus.work": ["Work"] } },
  });
  const originalSet = harness.browser.storage.local.set;
  let migrationBlocked = true;
  let migrationWrites = 0;
  harness.browser.storage.local.set = async (values) => {
    if (Object.prototype.hasOwnProperty.call(values, "schemaVersion")) {
      migrationWrites += 1;
      if (migrationBlocked) {
        throw new Error("migration storage unavailable");
      }
    }
    return originalSet(values);
  };

  await settle();

  // Startup migration exhausted its retries: the legacy map and the old schema
  // version are still on disk, so migration is still owed.
  assert.ok(migrationWrites >= 1);
  assert.notEqual(harness.storageData.schemaVersion, 2);
  assert.equal(harness.storageData.lenses, undefined);

  // Lens access stays closed while the migration is still owed.
  await assert.rejects(
    harness.request({ type: "lens-save", source: "empty", name: "New lens" }),
    (error) => error.code === "migration_pending",
  );
  assert.equal(harness.storageData.lenses, undefined);

  // Storage recovers: the deferred migration lands and the save is accepted.
  migrationBlocked = false;
  const saved = await harness.request({ type: "lens-save", source: "empty", name: "New lens" });
  assert.equal(saved.ok, true);
  assert.equal(harness.storageData.schemaVersion, 2);
  assert.deepEqual(
    harness.storageData.lenses.map((entry) => entry.name).sort(),
    ["New lens", "Work"],
  );

  // The next event-page wake must not re-run migration over the new lens.
  const reloaded = createHarness({ storage: harness.storageData });
  await settle();
  assert.deepEqual(
    reloaded.storageData.lenses.map((entry) => entry.name).sort(),
    ["New lens", "Work"],
  );
});

test("a migration that lands late keeps lenses already in storage (0197a974)", async () => {
  // A Firefox Sync pull or an Options settings import writes `lenses` directly,
  // so lenses can be on disk before a failed migration finally lands.
  const synced = lens("lens_synced", "Synced", [{ type: "title", value: "Work" }], ["com.apple.focus.work"]);
  const harness = createHarness({
    storage: {
      [LEGACY_KEY]: {
        "com.apple.focus.work": ["Work"],
        "com.apple.focus.personal": ["Personal"],
      },
      lenses: [synced],
    },
  });
  await settle();

  assert.equal(harness.storageData.schemaVersion, 2);
  assert.deepEqual(harness.storageData.lenses.map((entry) => entry.name), ["Synced", "Personal"]);
  // The Focus id the stored lens already claims is not given a second lens.
  assert.deepEqual(harness.storageData.lenses[0].triggers.appleFocusIds, ["com.apple.focus.work"]);
  assert.deepEqual(harness.storageData.lenses[1].triggers.appleFocusIds, ["com.apple.focus.personal"]);
});

test("a failed migration does not mirror the empty inventory to Sync (0197a974)", async () => {
  const harness = createHarness({
    storage: {
      syncLenses: true,
      [LEGACY_KEY]: { "com.apple.focus.work": ["Work"] },
    },
    storageSync: {},
  });
  const originalSet = harness.browser.storage.local.set;
  harness.browser.storage.local.set = async (values) => {
    if (Object.prototype.hasOwnProperty.call(values, "schemaVersion")) {
      throw new Error("migration storage unavailable");
    }
    return originalSet(values);
  };

  await settle();
  await settle();

  assert.deepEqual(harness.syncSets, []);
  assert.deepEqual(harness.syncData, {});
});

test("Focus-off falls back when the ownership marker write never landed (4bab1746)", async () => {
  const harness = createHarness({
    storage: {
      automationFallback: { kind: "all" },
      lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }], ["focus.work"])],
    },
    groups: [
      { id: 1, windowId: 1, title: "Work", collapsed: true },
      { id: 2, windowId: 1, title: "Other", collapsed: false },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: false },
      { id: 20, windowId: 1, groupId: 2, active: false },
    ],
  });
  await settle();

  const originalSet = harness.browser.storage.local.set;
  harness.browser.storage.local.set = async (values) => {
    if (Object.prototype.hasOwnProperty.call(values, "lastAppliedAppleFocusId")) {
      throw new Error("storage unavailable");
    }
    return originalSet(values);
  };

  await harness.context.handleAppleFocus("focus.work");
  await settle();

  // The activation is durable; both marker writes were rejected.
  assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_work" });
  assert.equal(harness.storageData.lastActivation.triggerId, "focus.work");
  assert.equal(harness.storageData.lastAppliedAppleFocusId, undefined);
  assert.equal(harness.groupState.find((group) => group.title === "Other").collapsed, true);

  // Focus-off arrives with no marker to match against. lastActivation still
  // proves appleFocus owns the view, so the fallback must be applied.
  harness.browser.storage.local.set = originalSet;
  await harness.context.handleAppleFocus(null);
  await settle();

  assert.deepEqual(harness.storageData.activeView, { kind: "all" });
  assert.equal(harness.storageData.lastAppliedAppleFocusId, null);
  assert.ok(harness.groupState.every((group) => group.collapsed === false));
});

test("a restarted background still recovers Focus ownership from lastActivation (4bab1746)", async () => {
  const storage = {
    automationFallback: { kind: "all" },
    lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }], ["focus.work"])],
    activeView: { kind: "lens", lensId: "lens_work" },
    lastActivation: { trigger: "appleFocus", triggerId: "focus.work", at: 1000 },
  };
  // Killed after the activation commit, before the ownership write: Firefox
  // still holds the collapsed groups.
  const harness = createHarness({
    storage,
    groups: [
      { id: 1, windowId: 1, title: "Work", collapsed: false },
      { id: 2, windowId: 1, title: "Other", collapsed: true },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: false },
      { id: 20, windowId: 1, groupId: 2, active: false },
    ],
  });
  await settle();
  assert.equal(harness.storageData.lastAppliedAppleFocusId, undefined);

  await harness.context.handleAppleFocus(null);
  await settle();

  assert.deepEqual(harness.storageData.activeView, { kind: "all" });
  assert.equal(harness.groupState.find((group) => group.title === "Other").collapsed, false);
});

test("calendar event-gone falls back when the ownership marker write never landed (4bab1746)", async () => {
  const start = "2026-07-07T13:00:00.000Z";
  const harness = createHarness({
    storage: {
      automationFallback: { kind: "all" },
      lenses: [lens("lens_cal", "Cal", [{ type: "title", value: "Work" }], [], ["Standup"])],
    },
    groups: [
      { id: 1, windowId: 1, title: "Work", collapsed: true },
      { id: 2, windowId: 1, title: "Other", collapsed: false },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: false },
      { id: 20, windowId: 1, groupId: 2, active: false },
    ],
  });
  await settle();

  const originalSet = harness.browser.storage.local.set;
  harness.browser.storage.local.set = async (values) => {
    if (Object.prototype.hasOwnProperty.call(values, "lastAppliedCalendarTriggerId")) {
      throw new Error("storage unavailable");
    }
    return originalSet(values);
  };

  await harness.context.handleCalendarEvents({ events: [{ id: "evt", title: "Standup", start }] });
  await settle();
  assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_cal" });
  assert.equal(harness.storageData.lastAppliedCalendarTriggerId, undefined);

  harness.browser.storage.local.set = originalSet;
  await harness.context.handleCalendarEvents({ events: [] });
  await settle();

  assert.deepEqual(harness.storageData.activeView, { kind: "all" });
  assert.equal(harness.storageData.lastAppliedCalendarTriggerId, null);
  assert.ok(harness.groupState.every((group) => group.collapsed === false));
});

test("a lost calendar marker is healed by the next matching envelope (4bab1746)", async () => {
  const start = "2026-07-07T13:00:00.000Z";
  const harness = createHarness({
    storage: {
      lenses: [lens("lens_cal", "Cal", [{ type: "title", value: "Work" }], [], ["Standup"])],
      activeView: { kind: "lens", lensId: "lens_cal" },
      lastActivation: { trigger: "calendar", triggerId: `evt|${start}`, at: 1000 },
    },
    ...twoGroups(),
  });
  await settle();

  await harness.context.handleCalendarEvents({ events: [{ id: "evt", title: "Standup", start }] });
  await settle();

  assert.equal(harness.storageData.lastAppliedCalendarTriggerId, `evt|${start}`);
  assert.equal(harness.storageData.lastActivation.at, 1000, "no redundant re-activation");
});

test("a finished Focus hand-back is not re-applied by a replayed Focus-off (4bab1746)", async () => {
  const harness = createHarness({
    storage: {
      automationFallback: { kind: "all" },
      lenses: [lens("lens_work", "Work", [{ type: "title", value: "Work" }], ["focus.work"])],
    },
    groups: [
      { id: 1, windowId: 1, title: "Work", collapsed: true },
      { id: 2, windowId: 1, title: "Other", collapsed: false },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: false },
      { id: 20, windowId: 1, groupId: 2, active: false },
    ],
  });
  await settle();
  await harness.context.handleAppleFocus("focus.work");
  await harness.context.handleAppleFocus(null);
  assert.deepEqual(harness.storageData.activeView, { kind: "all" });
  assert.equal(harness.storageData.lastAppliedAppleFocusId, null);

  // The user collapses a group by hand; a reconnect then replays Focus-off.
  harness.groupState.find((group) => group.title === "Other").collapsed = true;
  await harness.context.handleAppleFocus(null);

  assert.equal(harness.groupState.find((group) => group.title === "Other").collapsed, true);
});

test("Focus-off recovers ownership when the marker still names the previous Focus (4bab1746)", async () => {
  // Focus switched from work to personal; the personal marker write was lost.
  const harness = createHarness({
    storage: {
      automationFallback: { kind: "all" },
      lenses: [
        lens("lens_work", "Work", [{ type: "title", value: "Work" }], ["focus.work"]),
        lens("lens_personal", "Personal", [{ type: "title", value: "Personal" }], ["focus.personal"]),
      ],
      activeView: { kind: "lens", lensId: "lens_personal" },
      lastActivation: { trigger: "appleFocus", triggerId: "focus.personal", at: 1000 },
      lastAppliedAppleFocusId: "focus.work",
    },
    ...twoGroups(),
  });
  await settle();

  await harness.context.handleAppleFocus(null);

  assert.deepEqual(harness.storageData.activeView, { kind: "all" });
  assert.equal(harness.storageData.lastAppliedAppleFocusId, null);
});

test("a calendar event that returns after its hand-back activates its lens again (4bab1746)", async () => {
  const start = "2026-07-07T13:00:00.000Z";
  const event = { id: "evt", title: "Standup", start };
  const harness = createHarness({
    storage: {
      automationFallback: { kind: "all" },
      lenses: [lens("lens_cal", "Cal", [{ type: "title", value: "Work" }], [], ["Standup"])],
    },
    ...twoGroups(),
  });
  await settle();

  await harness.context.handleCalendarEvents({ events: [event] });
  await harness.context.handleCalendarEvents({ events: [] });
  assert.deepEqual(harness.storageData.activeView, { kind: "all" });

  // A feed glitch dropped the event for one refresh; it is back with the same id.
  await harness.context.handleCalendarEvents({ events: [event] });

  assert.deepEqual(harness.storageData.activeView, { kind: "lens", lensId: "lens_cal" });
  assert.equal(harness.storageData.lastAppliedCalendarTriggerId, `evt|${start}`);
});

function syncDeletionHarness() {
  const localLens = { ...lens("lens_work", "Work", [{ type: "title", value: "Work" }]), updatedAt: 1000 };
  return createHarness({
    storage: {
      syncLenses: true,
      lenses: [localLens],
      lensSyncMeta: { lensOrderUpdatedAt: 1000 },
      activeView: { kind: "lens", lensId: "lens_work" },
      lastActivation: { trigger: "manual", at: 1000 },
    },
    storageSync: {
      "lens/lens_work": { lens: localLens, schedule: null },
      lensOrder: { ids: ["lens_work"], updatedAt: 1000 },
    },
    groups: [
      { id: 1, windowId: 1, title: "Work", collapsed: false },
      { id: 2, windowId: 1, title: "Other", collapsed: true },
    ],
    tabs: [
      { id: 10, windowId: 1, groupId: 1, active: false },
      { id: 20, windowId: 1, groupId: 2, active: false },
    ],
  });
}

// Drives a remote deletion of the active lens while every tabGroups.query is
// rejected, so the view commit lands but the expansion that should follow does
// not. Returns the lensOrder stamp so a caller can re-fire the same pull.
async function applyInterruptedSyncDeletion(harness) {
  const originalQuery = harness.browser.tabGroups.query;
  let rejectQueries = true;
  harness.browser.tabGroups.query = async (query) => {
    if (rejectQueries) {
      throw new Error("tabGroups unavailable");
    }
    return originalQuery(query);
  };
  const orderUpdatedAt = Date.now() + 600000;
  await harness.browser.storage.sync.set({ lensOrder: { ids: [], updatedAt: orderUpdatedAt } });
  await waitFor(() => assert.deepEqual(harness.storageData.lenses, []));
  await settle();

  // The deletion is committed and the label says All groups, but Firefox still
  // holds the deleted lens's collapsed group.
  assert.deepEqual(harness.storageData.activeView, { kind: "all" });
  assert.ok(isRecordLike(harness.storageData.pendingViewReconcile), "expansion is still owed");
  assert.equal(harness.groupState.find((group) => group.title === "Other").collapsed, true);
  return {
    orderUpdatedAt,
    allowQueries() {
      rejectQueries = false;
    },
  };
}

function isRecordLike(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

test("an interrupted Sync-deletion expansion is finished on the next startup (be6edc41)", async () => {
  const harness = syncDeletionHarness();
  await settle();
  await applyInterruptedSyncDeletion(harness);

  // Event page dies before the expansion; state is reused verbatim on wake.
  const reloaded = createHarness({
    storage: harness.storageData,
    storageSync: harness.syncData,
    groups: harness.groupState,
    tabs: harness.tabState,
  });
  await waitFor(() => assert.ok(reloaded.groupState.every((group) => group.collapsed === false)));
  assert.equal(reloaded.storageData.pendingViewReconcile, null);
});

test("a rejected Sync-deletion expansion is retried by the next pull (be6edc41)", async () => {
  const harness = syncDeletionHarness();
  await settle();
  const interrupted = await applyInterruptedSyncDeletion(harness);

  // The next pull merges to "nothing changed" and used to return before any
  // physical reconciliation; the owed expansion must still be applied.
  interrupted.allowQueries();
  await harness.browser.storage.sync.set({ lensOrder: { ids: [], updatedAt: interrupted.orderUpdatedAt } });
  await waitFor(() => assert.ok(harness.groupState.every((group) => group.collapsed === false)));
  assert.equal(harness.storageData.pendingViewReconcile, null);
});

test("a manual switch after an interrupted deletion is not overridden (be6edc41)", async () => {
  const harness = syncDeletionHarness();
  await settle();
  await applyInterruptedSyncDeletion(harness);

  const reloaded = createHarness({
    storage: {
      ...harness.storageData,
      lenses: [lens("lens_new", "New", [{ type: "title", value: "Work" }])],
      activeView: { kind: "lens", lensId: "lens_new" },
      lastActivation: { trigger: "manual", at: Date.now() },
    },
    groups: harness.groupState,
    tabs: harness.tabState,
  });
  await waitFor(() => assert.equal(reloaded.storageData.pendingViewReconcile, null));
  assert.deepEqual(reloaded.storageData.activeView, { kind: "lens", lensId: "lens_new" });
  assert.equal(reloaded.groupState.find((group) => group.title === "Other").collapsed, true);
});

test("a manual All after an interrupted deletion keeps its manual trigger (be6edc41)", async () => {
  const harness = syncDeletionHarness();
  await settle();
  await applyInterruptedSyncDeletion(harness);

  // The user picked All groups by hand, which expanded everything itself.
  const reloaded = createHarness({
    storage: { ...harness.storageData, lastActivation: { trigger: "manual", at: Date.now() } },
    groups: harness.groupState.map((group) => ({ ...group, collapsed: false })),
    tabs: harness.tabState,
  });
  await waitFor(() => assert.equal(reloaded.storageData.pendingViewReconcile, null));
  assert.equal(reloaded.storageData.lastActivation.trigger, "manual");
});

test("an untitled group left by a failed metadata write is completed on wake (9a2a99ac)", async () => {
  const harness = createHarness({
    storage: { aiGroupingEnabled: true },
    tabs: [
      { id: 10, windowId: 1, url: "https://a.com", title: "Alpha", groupId: -1 },
      { id: 11, windowId: 1, url: "https://b.com", title: "Beta", groupId: -1 },
    ],
  });
  await settle();
  harness.browser.tabGroups.update = async () => { throw new Error("group vanished"); };

  const result = await harness.request({
    type: "ai-group-apply",
    windowId: 1,
    groups: [{ topic: "Work", color: "blue", tabs: [{ id: 10 }, { id: 11 }] }],
  });
  assert.equal(result.ok, false);

  // Firefox kept the group and its members; the metadata is still owed.
  const orphan = harness.groupState.find((group) => group.title === "");
  assert.ok(orphan, "an untitled group was left behind");
  assert.equal(harness.sessionData.pendingGroupMetadata.length, 1);
  assert.equal(harness.sessionData.pendingGroupMetadata[0].title, "Work");
  assert.equal(harness.sessionData.pendingGroupMetadata[0].groupId, orphan.id);
  assert.deepEqual(harness.sessionData.pendingGroupMetadata[0].tabIds, [10, 11]);

  // Same browser session, new event page: storage.session survives.
  const reloaded = createHarness({
    storage: harness.storageData,
    sessionData: harness.sessionData,
    groups: harness.groupState,
    tabs: harness.tabState,
  });
  await waitFor(() => assert.equal(
    reloaded.groupState.find((group) => group.id === orphan.id).title,
    "Work",
  ));
  assert.equal(reloaded.groupState.find((group) => group.id === orphan.id).color, "blue");
  assert.deepEqual(reloaded.sessionData.pendingGroupMetadata, []);
  assert.deepEqual(reloaded.groupCreations, [], "no duplicate group was created");
});

test("a retried createTabGroup completes its own orphan instead of skipping it (9a2a99ac)", async () => {
  const harness = createHarness({
    storage: { busToken: BUS_TOKEN },
    tabs: [
      { id: 10, windowId: 1, url: "https://example.test/", groupId: -1 },
      { id: 11, windowId: 1, url: "https://second.test/", groupId: -1 },
    ],
  });
  await settle();
  const socket = await authenticatedCreateTabGroupSocket(harness);
  const payload = createTabGroupPayload({
    match: { urls: ["https://example.test/", "https://second.test/"] },
  });

  const originalUpdate = harness.browser.tabGroups.update;
  harness.browser.tabGroups.update = async () => { throw new Error("group vanished"); };
  await sendCreateTabGroupEnvelope(socket, payload);

  const failure = lastCreateTabGroupResultPayload(harness);
  assert.equal(failure.ok, false);
  assert.equal(failure.error, "group_failed");
  const orphan = harness.groupState.find((group) => group.title === "");
  assert.ok(orphan, "an untitled group was left behind");
  // The peer must be able to identify the orphan it now owns.
  assert.equal(failure.groupId, orphan.id);
  assert.equal(failure.windowId, 1);

  // Retrying the same request must finish the orphan, not report its own tabs
  // as already_grouped_elsewhere and not create a duplicate.
  harness.browser.tabGroups.update = originalUpdate;
  await sendCreateTabGroupEnvelope(socket, payload);

  const retry = lastCreateTabGroupResultPayload(harness);
  assert.equal(retry.ok, true);
  assert.equal(retry.groupId, orphan.id);
  assert.deepEqual(retry.grouped.sort(), ["https://example.test/", "https://second.test/"]);
  assert.deepEqual(retry.skipped, []);
  assert.equal(harness.groupState.find((group) => group.id === orphan.id).title, "Bus Group");
  assert.equal(harness.groupState.filter((group) => group.title === "Bus Group").length, 1);
  assert.equal(harness.groupCreations.length, 1, "no duplicate group was created");
  assert.deepEqual(harness.sessionData.pendingGroupMetadata, []);
});

test("a rejected tabs.group leaves no record that could rename another group (9a2a99ac)", async () => {
  const harness = createHarness({
    groups: [{ id: 5, windowId: 1, title: "", collapsed: false }],
    tabs: [
      { id: 10, windowId: 1, url: "https://a.com", groupId: 5 },
      { id: 11, windowId: 1, url: "https://b.com", groupId: 5 },
    ],
    groupFailTabIds: [10],
  });
  await settle();

  const result = await harness.context.applyTabGrouping(
    [{ topic: "Work", color: "blue", tabs: [{ id: 10 }, { id: 11 }] }],
    1,
  );
  assert.deepEqual(clone(result.failures), ["Work"]);
  assert.deepEqual(harness.sessionData.pendingGroupMetadata, []);

  await harness.context.reconcilePendingGroupMetadata();
  assert.equal(harness.groupState.find((group) => group.id === 5).title, "");
});

test("recovery without a group id only finishes a group holding exactly its tabs (9a2a99ac)", async () => {
  // The page died after recording the intent but before learning the group id.
  const harness = createHarness({
    sessionData: {
      pendingGroupMetadata: [
        { token: "pgm_mixed", title: "Work", color: "blue", tabIds: [10] },
        { token: "pgm_exact", title: "Docs", color: "green", tabIds: [20, 21] },
      ],
    },
    groups: [
      { id: 5, windowId: 1, title: "", collapsed: false },
      { id: 6, windowId: 1, title: "", collapsed: false },
    ],
    tabs: [
      { id: 10, windowId: 1, url: "https://a.com", groupId: 5 },
      { id: 12, windowId: 1, url: "https://c.com", groupId: 5 },
      { id: 20, windowId: 1, url: "https://d.com", groupId: 6 },
      { id: 21, windowId: 1, url: "https://e.com", groupId: 6 },
    ],
  });
  await waitFor(() => assert.deepEqual(harness.sessionData.pendingGroupMetadata, []));

  // Group 5 also holds a tab the record never moved, so it is not provably ours.
  assert.equal(harness.groupState.find((group) => group.id === 5).title, "");
  assert.equal(harness.groupState.find((group) => group.id === 6).title, "Docs");
  assert.equal(harness.groupState.find((group) => group.id === 6).color, "green");
});
