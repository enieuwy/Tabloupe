const WS_URL = "ws://127.0.0.1:8767";
const MIN_RECONNECT_MS = 1000;
// Cap the alarm-backed retry at 10 minutes: while the optional daemon is
// offline, a 1-minute alarm would wake the suspended event page forever
// (battery drain). Every wake also calls connect() from start(), and any
// popup/options interaction wakes the page, so recovery stays prompt.
const MAX_RECONNECT_MS = 600000;
const MIN_RECONNECT_ALARM_MINUTES = 1;
const OPTIONS_NOTIFICATION_PREFIX = "focus-unmapped-";
const UNBOUND_APPLE_FOCUS_NOTIFICATION_ID = `${OPTIONS_NOTIFICATION_PREFIX}current`;
// On-device FoundationModels can take ~1s/tab; a busy window easily exceeds 60s.
// Cloud backends return in a few seconds. Budget generously — the popup caches
// per window, so a slow run isn't lost if the user closes the popup.
const GROUPING_TIMEOUT_MS = 120000;
const BUS_TOKEN_KEY = "busToken";
const BUS_PAIRING_STATUS_KEY = "busPairingStatus";
const AUTH_OK_TIMEOUT_MS = 5000;
const BUS_AUTH_STATES = Object.freeze({
  UNAUTHENTICATED: "unauthenticated",
  AWAITING_AUTH_OK: "awaitingAuthOk",
  AUTHENTICATED: "authenticated",
  LEGACY: "legacy",
});
const BUS_PAIRING_STATUSES = Object.freeze({
  PAIRED: "paired",
  PAIRING_FAILED: "pairing_failed",
  PAIRING_REQUIRED: "pairing_required",
  LEGACY: "legacy (unpaired)",
});
const AI_GROUPING_ENABLED_KEY = "aiGroupingEnabled";
const AI_PROVIDER_KEY = "aiProvider";
const AI_PIN_TO_FOCUS_KEY = "aiPinToFocus";
const AI_GROUPING_PROMPT_KEY = "aiGroupingPrompt";
const AI_GROUPING_PROMPT_MAX = 4000;
const AI_AUTO_GROUP_KEY = "aiAutoGroup";
const DEFAULT_TAB_SEARCH_SHORTCUT = Object.freeze({ ctrl: true, alt: false, shift: false, meta: false, key: "s" });
const DISCARD_COLLAPSED_TABS_KEY = "discardCollapsedTabs";
const AUTO_GROUP_DEBOUNCE_MS = 5000;
const AUTO_GROUP_COOLDOWN_MS = 30000;
const SCHEDULE_ALARM_NAME = "lens-schedule-tick";
const FOCUS_SESSION_HISTORY_KEY = "focusSessionHistory";
const LENS_SNAPSHOTS_KEY = "lensTabSnapshots";
const MAX_LENS_SNAPSHOTS = 50;
const MAX_SNAPSHOT_TABS = 200;
const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
const TIMED_SESSION_KEY = "timedLensSession";
const TIMED_SESSION_ALARM = "lens-timed-end";
const SYNC_LENSES_KEY = "syncLenses";
const SYNC_LAST_ERROR_KEY = "syncLastError";
const LENS_SYNC_META_KEY = "lensSyncMeta";
const LENS_SYNC_PUSH_DEBOUNCE_MS = 2000;
const MAX_SYNC_LENS_ITEM_BYTES = 7500;
const MAX_FOCUS_SESSION_HISTORY = 1000;
// Default system prompt. The user can replace it wholesale from Options (stored
// in aiGroupingPrompt); an empty override falls back to this default.
const GROUPING_SYSTEM_PROMPT =
  "You organize a user's open browser tabs into a small number of topic groups. " +
  "Group tabs that share a project, task, or subject. Prefer " +
  "two to six groups. Every tab index belongs to exactly one group. Topic labels must be short " +
  '(1-4 words). Respond with ONLY a JSON object of the form ' +
  '{"groups":[{"topic":"...","tabIndices":[0,1]}]} and nothing else.';
const GROUPABLE_URL = /^https?:\/\//i;
const DEFAULT_COOKIE_STORE_ID = "firefox-default";
const PRIVATE_COOKIE_STORE_ID = "firefox-private";
// Firefox tab-group colors. Assigned round-robin so adjacent groups differ;
// the model only proposes topics + members, never presentation.
const TAB_GROUP_COLORS = ["blue", "cyan", "green", "orange", "pink", "purple", "red", "yellow"];

// macOS notifications silently truncate (or drop) very long bodies. Cap the
// variable-length group/title lists embedded in messages so a window with many
// tab groups still produces a readable, deliverable notification.
const NOTIFICATION_LIST_MAX = 12;

const LEGACY_MAP_KEY = "focus" + "Mappings";
const LENS_MIGRATION_MAX_ATTEMPTS = 3;

// Which Apple Focus id automation last applied. Persisted in storage.local
// (not memory) so a focus-off arriving after the event page suspended, or a
// stale same-id replay on reconnect, is still handled correctly.
const LAST_APPLIED_APPLE_FOCUS_KEY = "lastAppliedAppleFocusId";
const LAST_APPLIED_CALENDAR_TRIGGER_KEY = "lastAppliedCalendarTriggerId";
// A persisted view change is two steps: the storage commit, then the physical
// expand/collapse. Where the two cannot be one transaction (a Sync pull that
// resets an orphaned activeView), the commit also records the physical work
// still owed, so an interrupted or failed expansion is resumed instead of
// leaving groups collapsed under an "All groups" label forever.
const PENDING_VIEW_RECONCILE_KEY = "pendingViewReconcile";
// Metadata for a tab group that Firefox has already created but that never
// received its title/color. Recorded before tabs.group so an interruption
// anywhere in the transaction leaves a resumable record of the orphan. Tab and
// group ids are only stable within one browser session, so the record lives in
// storage.session (memory-only where that is missing): a record that outlived
// its session would name unrelated tabs and groups.
const PENDING_GROUP_METADATA_KEY = "pendingGroupMetadata";
const MAX_PENDING_GROUP_METADATA = 8;
// Records whose transaction is still running in this page. Recovery skips them
// so it never races the grouping call that owns them.
const inFlightGroupMetadataTokens = new Set();
let pendingGroupMetadataMemory = [];
let pendingGroupMetadataQueue = Promise.resolve();
let focusBadge = { text: "", color: null, title: "Tabloupe" };
const transientViewsByWindow = new Map();
let lastError = null;
let socket = null;
let reconnectDelay = MIN_RECONNECT_MS;
let reconnectTimer = null;
// Storage writes are asynchronous. Keep lifecycle updates ordered so a fast
// close cannot persist "reconnecting" before an earlier "connected" write.
let connectionStateUpdateQueue = Promise.resolve();
let messageQueue = Promise.resolve();
// Resolves once the one-time legacy->v2 lens migration has finished (or been
// determined unnecessary). Every lens read/write awaits it so a lens mutation
// racing startup can't land between the migration's read and its write.
let resolveLensMigrationReady;
let lensMigrationReady = new Promise((resolve) => {
  resolveLensMigrationReady = resolve;
});
// Non-null while the legacy->v2 migration is still owed because every attempt
// failed. schemaVersion is then still < 2 and `lenses` lacks the legacy-derived
// lenses, so lens access stays closed (and retries the migration) until it
// lands or proves unnecessary, rather than letting callers edit or mirror an
// inventory that the resumed migration still has to extend.
let lensMigrationError = null;
let lensMigrationRetry = null;
let groupingRequestSeq = 0;
const pendingGroupingRequests = new Map();
let socketAuthState = BUS_AUTH_STATES.UNAUTHENTICATED;
let socketAuthTimer = null;
let socketAuthContext = null;
let pairingStatus = null;
let loggedLegacyActivateView = false;
let loggedLegacyCreateTabGroup = false;
// Per-window cache of the last preview so the ephemeral popup can show a result
// instantly on reopen (and survive being closed mid-compute). Cleared on apply,
// dismiss, window close, or TTL expiry.
const PROPOSAL_TTL_MS = 5 * 60 * 1000;
const lastProposalByWindow = new Map();
// Per-window proposal generation. Bumped on dismiss, apply, and window close so
// an AI preview that was already computing when the proposal was invalidated
// cannot repopulate the cache with a stale/just-cleared proposal.
const proposalGenByWindow = new Map();

// AI previews collapse onto one in-flight request per window so re-opening the
// popup or clicking Regroup mid-compute can't fan out duplicate daemon/LLM calls.
const inflightPreviews = new Map();
let autoGroupEnabled = false;
const autoGroupDebounceTimers = new Map();
const autoGroupCooldown = new Set();
const autoGroupCooldownTimers = new Map();
// True single-flight guard: a per-window run holds this for the whole
// compute+commit. The cooldown alone can't serialize runs because on-device
// clustering can outlive AUTO_GROUP_COOLDOWN_MS, letting a later run start and
// then fail re-validation ("no_groups") on tabs the first run already grouped.
// Maps windowId -> a promise that resolves when the run finishes, so a manual
// preview can await an auto-group pass instead of racing a second clustering.
const autoGroupInflight = new Map();
const windowProfileOverrides = new Map();
let containersCache = null;
let containersCacheGen = 0;
let lensSyncEnabled = false;
let applyingInboundLensSync = false;
let lensSyncPushTimer = null;
let pendingLensSyncAll = false;
let pendingLensSyncPrefs = false;
let pendingLensSyncOrder = false;
const pendingLensSyncIds = new Set();
const pendingLensSyncRemovedIds = new Set();
// Serializes lens-sync side effects (timestamp records, pushes, pulls) so their
// read-modify-writes can't clobber each other. Kept separate from the
// user-facing messageQueue so a slow Firefox Sync round-trip never blocks lens
// activation. `lensSyncMutationSeq` bumps on every local change queued for push,
// letting a push detect edits that landed while it was in flight.
let lensSyncQueue = Promise.resolve();
let lensSyncMutationSeq = 0;
let lensSyncTimestampQueued = false;
let pendingLensSyncTimestampOrder = false;
let pendingLensSyncTimestampPrefs = false;

// Firefox delivers our own storage.local writes back through storage.onChanged,
// and that event can arrive after the inbound-apply flag was already cleared
// (the set() promise and the change notification are independent). A boolean
// guard alone therefore leaks the echo through as a "local edit": the snapshot
// we just merged gets pushed straight back to Sync and the local timestamps are
// bumped, waking every other device for a no-op round trip. Remember the exact
// values written by an inbound apply and swallow the change event matching them.
const MAX_INBOUND_SYNC_ECHOES = 8;
const inboundSyncEchoes = [];
// A remote snapshot that could not be committed locally must be retried before
// any local push, otherwise the next local edit republishes stale state over the
// newer remote one (cross-device data loss).
let pendingInboundLensSyncApply = false;
let inboundLensSyncRetryTimer = null;
let inboundLensSyncRetryAttempts = 0;
const MAX_INBOUND_LENS_SYNC_RETRIES = 3;
const INBOUND_LENS_SYNC_RETRY_MS = 5000;

function recordInboundSyncEcho(values) {
  const entries = Object.entries(values).map(([key, value]) => [key, JSON.stringify(value)]);
  if (entries.length === 0) {
    return null;
  }
  const echo = new Map(entries);
  inboundSyncEchoes.push(echo);
  while (inboundSyncEchoes.length > MAX_INBOUND_SYNC_ECHOES) {
    inboundSyncEchoes.shift();
  }
  return echo;
}

function forgetInboundSyncEcho(echo) {
  const index = echo ? inboundSyncEchoes.indexOf(echo) : -1;
  if (index >= 0) {
    inboundSyncEchoes.splice(index, 1);
  }
}

// True when every changed key carries exactly the value an inbound apply wrote.
// A genuine local edit that happens to be byte-identical is indistinguishable —
// and suppressing its push is harmless, because Sync already holds that content.
function consumeInboundSyncEcho(changes) {
  const keys = Object.keys(changes);
  if (keys.length === 0) {
    return false;
  }
  for (let index = 0; index < inboundSyncEchoes.length; index += 1) {
    const echo = inboundSyncEchoes[index];
    if (keys.every((key) => echo.has(key) && echo.get(key) === JSON.stringify(changes[key].newValue))) {
      for (const key of keys) {
        echo.delete(key);
      }
      if (echo.size === 0) {
        inboundSyncEchoes.splice(index, 1);
      }
      return true;
    }
  }
  return false;
}

function scheduleInboundLensSyncRetry() {
  if (inboundLensSyncRetryTimer !== null) {
    return;
  }
  if (inboundLensSyncRetryAttempts >= MAX_INBOUND_LENS_SYNC_RETRIES) {
    // Stop rather than pin the event page awake forever; syncLastError stays
    // visible and the next sync event or startup reconcile re-pulls.
    pendingInboundLensSyncApply = false;
    inboundLensSyncRetryAttempts = 0;
    return;
  }
  inboundLensSyncRetryAttempts += 1;
  inboundLensSyncRetryTimer = setTimeout(() => {
    inboundLensSyncRetryTimer = null;
    pullLensSync().catch((error) => console.error("Lens sync pull retry failed:", error));
  }, INBOUND_LENS_SYNC_RETRY_MS * inboundLensSyncRetryAttempts);
}

function enqueueLensSync(task) {
  const queued = lensSyncQueue.then(task, task);
  lensSyncQueue = queued.catch(() => {});
  return queued;
}

// Per-window ephemeral view state (transient views, automation overrides).
// windowIds are only stable within one browser session, so this is mirrored
// to storage.session: it survives event-page suspension but is cleared on
// browser exit. Falls back to memory-only where storage.session is missing.
const sessionStore = typeof browser !== "undefined" && browser.storage && browser.storage.session
  ? browser.storage.session
  : null;
const SESSION_WINDOW_STATE_KEY = "windowViewState";

async function loadSessionWindowState() {
  if (!sessionStore) {
    return;
  }
  try {
    const stored = await sessionStore.get(SESSION_WINDOW_STATE_KEY);
    const state = isRecord(stored[SESSION_WINDOW_STATE_KEY]) ? stored[SESSION_WINDOW_STATE_KEY] : {};
    const transientViews = isRecord(state.transientViews) ? state.transientViews : {};
    for (const [key, view] of Object.entries(transientViews)) {
      const windowId = Number(key);
      if (Number.isInteger(windowId) && isRecord(view) && view.kind === "transient") {
        transientViewsByWindow.set(windowId, view);
      }
    }
    const windowProfiles = isRecord(state.windowProfiles) ? state.windowProfiles : {};
    for (const [key, profile] of Object.entries(windowProfiles)) {
      const windowId = Number(key);
      const normalized = normalizeWindowProfile(profile);
      if (Number.isInteger(windowId) && normalized.kind !== "default") {
        windowProfileOverrides.set(windowId, normalized);
      }
    }
  } catch (error) {
    console.error("Session window state load error:", error);
  }
}

let sessionPersistQueue = Promise.resolve();
let sessionPersistInFlight = false;
let sessionPersistPending = null;
let sessionPersistRetryTimer = null;
let sessionPersistRetryAttempts = 0;
// A permanently failing storage.session (quota, shutdown, missing API) must not
// keep re-arming a 1s timer forever: that pins the MV2 event page awake.
const MAX_SESSION_PERSIST_RETRIES = 5;

function snapshotSessionWindowState() {
  const state = { transientViews: {}, windowProfiles: {} };
  for (const [windowId, view] of transientViewsByWindow) {
    state.transientViews[windowId] = view;
  }
  for (const [windowId, profile] of windowProfileOverrides) {
    state.windowProfiles[windowId] = profile;
  }
  return state;
}

function scheduleSessionWindowStateRetry() {
  if (sessionPersistRetryTimer !== null) {
    return;
  }
  if (sessionPersistRetryAttempts >= MAX_SESSION_PERSIST_RETRIES) {
    // Give up: per-window view state is session-scoped and reconstructible, so
    // dropping it beats holding the event page (and the snapshot) hostage.
    sessionPersistPending = null;
    console.error("Session window state save abandoned after repeated failures");
    return;
  }
  sessionPersistRetryAttempts += 1;
  sessionPersistRetryTimer = setTimeout(() => {
    sessionPersistRetryTimer = null;
    startSessionWindowStatePersist();
  }, 1000 * sessionPersistRetryAttempts);
}

async function drainSessionWindowStatePersist() {
  while (sessionPersistPending !== null) {
    const state = sessionPersistPending;
    sessionPersistPending = null;
    try {
      await sessionStore.set({ [SESSION_WINDOW_STATE_KEY]: state });
      sessionPersistRetryAttempts = 0;
    } catch (error) {
      console.error("Session window state save error:", error);
      // A newer snapshot wins over the failed one. If this is still the newest
      // state, retain it for one bounded retry rather than growing a write chain.
      if (sessionPersistPending === null) {
        sessionPersistPending = state;
      }
      scheduleSessionWindowStateRetry();
      break;
    }
  }
  sessionPersistInFlight = false;
}

function startSessionWindowStatePersist() {
  if (!sessionStore || sessionPersistInFlight || sessionPersistPending === null) {
    return sessionPersistQueue;
  }
  if (sessionPersistRetryTimer !== null) {
    clearTimeout(sessionPersistRetryTimer);
    sessionPersistRetryTimer = null;
  }
  sessionPersistInFlight = true;
  sessionPersistQueue = drainSessionWindowStatePersist();
  return sessionPersistQueue;
}

function persistSessionWindowState() {
  if (!sessionStore) {
    return sessionPersistQueue;
  }
  // Only the latest mirror is useful after event-page suspension. Replace a
  // pending snapshot while an earlier storage.session write is in flight.
  sessionPersistPending = snapshotSessionWindowState();
  return startSessionWindowStatePersist();
}

const sessionStateReady = loadSessionWindowState();

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

// Externally-supplied ids (Apple Focus ids from the daemon) are used as plain
// object keys in storage; never let them name prototype machinery.
function isUnsafeKey(key) {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}
const MAX_FOCUS_METADATA_ENTRIES = 200;
const MAX_FOCUS_METADATA_ID_LENGTH = 256;
const MAX_FOCUS_CATALOG_NAME_LENGTH = 160;
const MAX_FOCUS_CATALOG_ICON_LENGTH = 64;
const MAX_FOCUS_CATALOG_COLOR_LENGTH = 64;

function isFocusMetadataId(id) {
  return typeof id === "string" && id.length > 0 && id.length <= MAX_FOCUS_METADATA_ID_LENGTH && !isUnsafeKey(id);
}

function trimSeenFocusIds(seenFocusIds, currentId) {
  const evictable = Object.keys(seenFocusIds)
    .filter((id) => id !== currentId)
    .sort((a, b) => {
      const aLastSeen = isRecord(seenFocusIds[a]) && typeof seenFocusIds[a].lastSeen === "number" ? seenFocusIds[a].lastSeen : 0;
      const bLastSeen = isRecord(seenFocusIds[b]) && typeof seenFocusIds[b].lastSeen === "number" ? seenFocusIds[b].lastSeen : 0;
      return aLastSeen - bLastSeen;
    });
  let count = Object.keys(seenFocusIds).length;
  for (const id of evictable) {
    if (count <= MAX_FOCUS_METADATA_ENTRIES) break;
    delete seenFocusIds[id];
    count -= 1;
  }
}

// A focus maps to a list of tab-group titles. An empty list means "seen but
// intentionally ignored".
function normalizeTitles(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = new Set();
  const titles = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const title = item.trim();
    if (title && !seen.has(title)) {
      seen.add(title);
      titles.push(title);
    }
  }
  return titles;
}

const MAX_PENDING_BUS_WORK = 100;
let pendingBusWork = 0;
const pendingBusStateWork = new Map();

function enqueueFocusWork(task, { bus = false, coalesceKey = null } = {}) {
  if (bus && coalesceKey) {
    const existing = pendingBusStateWork.get(coalesceKey);
    if (existing) {
      // Focus, calendar, and catalog envelopes are state snapshots: while one
      // waits, the newest snapshot supersedes all earlier queued snapshots.
      existing.task = task;
      return existing.promise;
    }
    if (pendingBusWork >= MAX_PENDING_BUS_WORK) {
      return Promise.resolve({ dropped: true });
    }
    const slot = { task: null, promise: null };
    pendingBusWork += 1;
    const queued = messageQueue.then(
      () => {
        pendingBusStateWork.delete(coalesceKey);
        return slot.task();
      },
      () => {
        pendingBusStateWork.delete(coalesceKey);
        return slot.task();
      },
    );
    slot.task = task;
    slot.promise = queued.finally(() => { pendingBusWork -= 1; });
    messageQueue = slot.promise.catch(() => {});
    pendingBusStateWork.set(coalesceKey, slot);
    return slot.promise;
  }
  if (bus && pendingBusWork >= MAX_PENDING_BUS_WORK) {
    return Promise.resolve({ dropped: true });
  }
  if (bus) pendingBusWork += 1;
  const queued = messageQueue.then(task, task);
  const result = bus ? queued.finally(() => { pendingBusWork -= 1; }) : queued;
  messageQueue = result.catch(() => {});
  return result;
}

// Per-window serialization for tab-group create/merge transactions. Manual Tab
// Search grouping, AI manual/auto apply, and the bus createTabGroup frame all
// snapshot existing groups by title then create-or-merge; without a shared lock
// two entry points can both observe no group named X and both create it,
// producing duplicate same-title groups. Each holder re-queries titles inside
// the lock so the snapshot is fresh.
const groupingLocks = new Map();
const groupingActiveWindows = new Set();

function groupingLockKey(windowId) {
  return typeof windowId === "number" ? windowId : "current";
}

function isGroupingLocked(windowId) {
  return groupingActiveWindows.has(groupingLockKey(windowId));
}

function withGroupingLock(windowId, task) {
  const key = groupingLockKey(windowId);
  const previous = groupingLocks.get(key) || Promise.resolve();
  const run = previous.then(() => {
    groupingActiveWindows.add(key);
    return task();
  });
  let tail;
  const released = run.finally(() => {
    groupingActiveWindows.delete(key);
    if (groupingLocks.get(key) === tail) {
      groupingLocks.delete(key);
    }
  });
  tail = released.catch(() => {});
  groupingLocks.set(key, tail);
  return run;
}

function withGroupingLocks(windowIds, task) {
  const ids = [...new Set(windowIds.filter((windowId) => typeof windowId === "number"))].sort((a, b) => a - b);
  return ids.reduceRight((next, windowId) => () => withGroupingLock(windowId, next), task)();
}


// browser.alarms and browser.notifications return promises in Firefox. These
// call sites are genuinely best-effort, but a bare promise turns an API failure
// into an unhandled event-page rejection, which hides the diagnostic.
function bestEffort(result, label) {
  if (result && typeof result.catch === "function") {
    result.catch((error) => console.error(label, error));
  }
  return result;
}

function clearReconnectTimer() {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  bestEffort(browser.alarms.clear("reconnect"), "Reconnect alarm clear failed:");
}

function scheduleReconnect() {
  clearReconnectTimer();
  const delay = reconnectDelay;
  reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_MS);
  // setTimeout is the primary mechanism; the alarm is a fallback in case
  // Firefox suspends the background page. Firefox alarms are minute-granular,
  // so keep the timer fast and only use the alarm as a conservative wake-up.
  bestEffort(browser.alarms.create("reconnect", {
    delayInMinutes: Math.max(delay / 60000, MIN_RECONNECT_ALARM_MINUTES),
  }), "Reconnect alarm create failed:");
  reconnectTimer = setTimeout(connect, delay);
}

function clearSocketAuthTimer() {
  if (socketAuthTimer !== null) {
    clearTimeout(socketAuthTimer);
    socketAuthTimer = null;
  }
}

function resetSocketAuthState() {
  clearSocketAuthTimer();
  socketAuthState = BUS_AUTH_STATES.UNAUTHENTICATED;
  socketAuthContext = null;
}

async function setPairingStatus(status) {
  pairingStatus = status;
  await browser.storage.local.set({ [BUS_PAIRING_STATUS_KEY]: status });
}

function normalizeBusToken(value) {
  if (typeof value !== "string") {
    return null;
  }
  const token = value.trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(token) ? token : null;
}

async function getBusToken() {
  const stored = await browser.storage.local.get(BUS_TOKEN_KEY);
  return normalizeBusToken(stored[BUS_TOKEN_KEY]);
}

function authCryptoAvailable() {
  return typeof crypto !== "undefined" &&
    crypto &&
    crypto.subtle &&
    typeof crypto.subtle.importKey === "function" &&
    typeof crypto.subtle.sign === "function" &&
    typeof crypto.getRandomValues === "function" &&
    typeof TextEncoder === "function";
}

function bytesToHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function randomHex(byteCount) {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

async function hmacHex(token, input) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(token),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(input));
  return bytesToHex(new Uint8Array(signature));
}

function canUseBusSocket() {
  return socket &&
    socket.readyState === WebSocket.OPEN &&
    (socketAuthState === BUS_AUTH_STATES.AUTHENTICATED || socketAuthState === BUS_AUTH_STATES.LEGACY);
}

function sendBusEnvelope(envelope) {
  if (!canUseBusSocket()) {
    return;
  }
  try {
    socket.send(JSON.stringify(envelope));
  } catch (error) {
    console.error("Bus send error:", error);
  }
}

async function lensStatePayload() {
  await lensMigrationReady;
  // One read so activeView, lastActivation, and lenses form a single consistent
  // snapshot. setActiveView writes activeView + lastActivation in one atomic
  // set(); separate reads here could interleave with that write and combine
  // fields from two different activations.
  const stored = await browser.storage.local.get(["activeView", "lastActivation", "lenses"]);
  const activeView = isPersistedView(stored.activeView) ? stored.activeView : { kind: "all" };
  const lenses = Array.isArray(stored.lenses)
    ? stored.lenses.map(normalizeLens).filter(Boolean)
    : [];
  const lens = activeView.kind === "lens"
    ? lenses.find((entry) => entry.id === activeView.lensId)
    : null;
  return {
    activeView,
    lens: lens ? {
      id: lens.id,
      name: lens.name,
      icon: lens.icon,
      color: lens.color,
    } : null,
    lastActivation: isRecord(stored.lastActivation) ? stored.lastActivation : null,
  };
}

let lensStatePublishSeq = 0;

async function publishLensState() {
  if (!canUseBusSocket()) {
    return;
  }
  // Serialize publications by revision: two activations (A then B) each read
  // their snapshot asynchronously, so B's payload can be built and sent before
  // A's. Stamp each publish and drop any snapshot that a newer publish has
  // superseded, so the peer never observes an out-of-order lensState.
  const seq = ++lensStatePublishSeq;
  const payload = await lensStatePayload();
  if (seq !== lensStatePublishSeq || !canUseBusSocket()) {
    return;
  }
  sendBusEnvelope({
    type: "lensState",
    schemaVersion: 1,
    payload,
  });
}

function publishLensStateSoon() {
  publishLensState().catch((error) => {
    console.error("Lens state publish error:", error);
  });
}

async function resolveExternalView(view) {
  if (!isRecord(view)) {
    return null;
  }
  if (view.kind === "all") {
    return { kind: "all" };
  }
  if (view.kind !== "lens") {
    return null;
  }
  const lenses = await getLenses();
  if (typeof view.lensId === "string") {
    return lenses.some((lens) => lens.id === view.lensId)
      ? { kind: "lens", lensId: view.lensId }
      : null;
  }
  if (typeof view.name === "string" && view.name.trim()) {
    const wanted = view.name.trim().toLowerCase();
    const matches = lenses.filter((lens) => lens.name.toLowerCase() === wanted);
    return matches.length === 1 ? { kind: "lens", lensId: matches[0].id } : null;
  }
  return null;
}

async function handleActivateViewEnvelope(msg) {
  if (socketAuthState !== BUS_AUTH_STATES.AUTHENTICATED) {
    if (socketAuthState === BUS_AUTH_STATES.LEGACY && !loggedLegacyActivateView) {
      loggedLegacyActivateView = true;
      console.warn("Ignoring activateView from unauthenticated legacy helper.");
    }
    return;
  }
  const payload = isRecord(msg.payload) ? msg.payload : {};
  const view = await resolveExternalView(payload.view);
  if (!view) {
    return;
  }
  await activateView(view, { trigger: "external", triggerId: "ws" });
}

function normalizeCreateTabGroupPayload(payload) {
  const rawRequestId = isRecord(payload) && typeof payload.requestId === "string" ? payload.requestId.trim() : "";
  // Any non-empty opaque id: it is only echoed back in the result, and rejecting
  // a peer's UUID/integer id used to drop the request with no response at all,
  // leaving that peer waiting for its own deadline.
  const requestId = rawRequestId !== "" && rawRequestId.length <= 128 && !/[\u0000-\u001f]/.test(rawRequestId)
    ? rawRequestId
    : null;
  if (!requestId) {
    return { requestId: null, ok: false };
  }

  const title = typeof payload.title === "string" ? payload.title.trim().slice(0, 128) : "";
  const match = isRecord(payload.match) ? payload.match : null;
  const urls = match && Array.isArray(match.urls) ? match.urls : null;
  if (title === "" || !urls || urls.length < 1 || urls.length > 64 || urls.some((url) => typeof url !== "string")) {
    return { requestId, ok: false };
  }

  let windowId = null;
  if (hasOwn(payload, "windowId") && payload.windowId !== null && payload.windowId !== undefined) {
    if (!Number.isInteger(payload.windowId)) {
      return { requestId, ok: false };
    }
    windowId = payload.windowId;
  }

  return {
    requestId,
    ok: true,
    request: {
      requestId,
      title,
      color: TAB_GROUP_COLORS.includes(payload.color) ? payload.color : null,
      urls: urls.slice(),
      windowId,
    },
  };
}

function sendCreateTabGroupResult(requestId, result) {
  sendBusEnvelope({
    type: "createTabGroupResult",
    schemaVersion: 1,
    payload: {
      requestId,
      ok: result.ok === true,
      groupId: typeof result.groupId === "number" ? result.groupId : null,
      windowId: typeof result.windowId === "number" ? result.windowId : null,
      grouped: Array.isArray(result.grouped) ? result.grouped : [],
      skipped: Array.isArray(result.skipped) ? result.skipped : [],
      error: typeof result.error === "string" ? result.error : null,
    },
  });
}

async function handleCreateTabGroupEnvelope(msg) {
  if (socketAuthState !== BUS_AUTH_STATES.AUTHENTICATED) {
    if (socketAuthState === BUS_AUTH_STATES.LEGACY && !loggedLegacyCreateTabGroup) {
      loggedLegacyCreateTabGroup = true;
      console.warn("Ignoring createTabGroup from unauthenticated legacy helper.");
    }
    return;
  }

  const payload = isRecord(msg.payload) ? msg.payload : {};
  const normalized = normalizeCreateTabGroupPayload(payload);
  if (!normalized.requestId) {
    return;
  }
  if (!normalized.ok) {
    sendCreateTabGroupResult(normalized.requestId, { ok: false, error: "invalid_payload" });
    return;
  }

  try {
    sendCreateTabGroupResult(normalized.requestId, await createTabGroupFromRequest(normalized.request));
  } catch (error) {
    console.error("createTabGroup failed:", error);
    // A metadata failure leaves a real, untitled group behind. Name it in the
    // reply so the peer can identify the orphan instead of guessing whether
    // anything happened at all.
    sendCreateTabGroupResult(normalized.requestId, {
      ok: false,
      error: "group_failed",
      groupId: error && typeof error.groupId === "number" ? error.groupId : null,
      windowId: error && typeof error.windowId === "number" ? error.windowId : null,
    });
  }
}

// A dropped state envelope is harmless — the next snapshot supersedes it — but a
// request-bearing frame must never be discarded silently: the peer would wait
// for its deadline and then retry an operation whose outcome it cannot know.
function respondToDroppedBusFrame(msg) {
  if (!isRecord(msg) || msg.type !== "createTabGroup" || socketAuthState !== BUS_AUTH_STATES.AUTHENTICATED) {
    return;
  }
  const normalized = normalizeCreateTabGroupPayload(isRecord(msg.payload) ? msg.payload : {});
  if (normalized.requestId) {
    sendCreateTabGroupResult(normalized.requestId, { ok: false, error: "busy" });
  }
}

async function recordSeen(rawId) {
  if (rawId === null) {
    await browser.storage.local.set({ lastFocusSeen: null });
    return;
  }

  if (!isFocusMetadataId(rawId)) {
    return;
  }

  const now = Date.now();
  const stored = await browser.storage.local.get("seenFocusIds");
  const seenFocusIds = isRecord(stored.seenFocusIds) ? { ...stored.seenFocusIds } : {};
  const previous = isRecord(seenFocusIds[rawId]) ? seenFocusIds[rawId] : {};
  seenFocusIds[rawId] = {
    firstSeen: typeof previous.firstSeen === "number" ? previous.firstSeen : now,
    lastSeen: now,
  };
  trimSeenFocusIds(seenFocusIds, rawId);

  await browser.storage.local.set({
    lastFocusSeen: rawId,
    seenFocusIds,
  });
}

function isSelectorType(type) {
  return ["title", "glob", "container", "color", "regex", "urlHost"].includes(type);
}

// No repetition of user-controlled expressions, alternatives, or backreferences.
// A single .* is useful for title searches; the bounded input limits its work.
function safeTitleRegex(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 128) return null;
  let inClass = false;
  let wildcard = false;
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i];
    if (char === "\\") {
      const next = value[++i];
      if (!next || !/^[dDsSwWbB\\.^$[\]{}()*+?|/-]$/.test(next)) return null;
    } else if (inClass) {
      if (char === "]") inClass = false;
    } else if (char === "[") {
      inClass = true;
    } else if (char === "." && value[i + 1] === "*") {
      if (wildcard) return null;
      wildcard = true;
      i += 1;
    } else if ("(){}|*+?".includes(char)) {
      return null;
    }
  }
  if (inClass) return null;
  try {
    return new RegExp(value);
  } catch (error) {
    return null;
  }
}

function normalizedSelectorValue(selector) {
  if (!isRecord(selector) || !isSelectorType(selector.type) || typeof selector.value !== "string") return "";
  const value = selector.value.trim();
  if (selector.type === "regex") return safeTitleRegex(value) ? value : "";
  if (selector.type === "color") {
    return [...TAB_GROUP_COLORS, "grey"].includes(value.toLowerCase()) ? value.toLowerCase() : "";
  }
  if (selector.type === "urlHost") {
    if (!value || /[\/\\:@?#\s]/.test(value)) return "";
    try {
      const host = new URL(`https://${value}`).hostname.toLowerCase();
      return host === value.toLowerCase() ? host : "";
    } catch (error) {
      return "";
    }
  }
  return value;
}

function validSelectors(value) {
  return Array.isArray(value) && value.every((selector) =>
    isRecord(selector) && isSelectorType(selector.type) && typeof selector.value === "string" &&
    (selector.type === "title" || normalizedSelectorValue(selector) !== ""));
}

function normalizedSelectors(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = new Set();
  const selectors = [];
  for (const selector of value) {
    if (!isRecord(selector) || !isSelectorType(selector.type)) {
      continue;
    }
    if (typeof selector.value !== "string") continue;
    const raw = normalizedSelectorValue(selector);
    if (raw === "" && selector.type !== "title") {
      continue;
    }
    const key = `${selector.type}\u0000${raw}`;
    if (!seen.has(key)) {
      seen.add(key);
      selectors.push({ type: selector.type, value: raw });
    }
  }
  return selectors;
}

function normalizedTriggerStrings(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = new Set();
  const result = [];
  for (const entry of value) {
    const raw = typeof entry === "string" ? entry.trim() : "";
    if (raw === "" || seen.has(raw)) {
      continue;
    }
    seen.add(raw);
    result.push(raw);
  }
  return result;
}

function isSpecialCookieStoreId(cookieStoreId) {
  return cookieStoreId === DEFAULT_COOKIE_STORE_ID || cookieStoreId === PRIVATE_COOKIE_STORE_ID;
}

function normalizeContainer(identity) {
  if (!isRecord(identity) || typeof identity.cookieStoreId !== "string" || isSpecialCookieStoreId(identity.cookieStoreId)) {
    return null;
  }
  return {
    cookieStoreId: identity.cookieStoreId,
    name: typeof identity.name === "string" ? identity.name : "",
    color: typeof identity.color === "string" ? identity.color : "",
    icon: typeof identity.icon === "string" ? identity.icon : "",
  };
}

function invalidateContainersCache() {
  containersCache = null;
  containersCacheGen += 1;
}

async function getContainers() {
  if (containersCache) {
    return containersCache;
  }
  const api = browser.contextualIdentities;
  if (!api || typeof api.query !== "function") {
    containersCache = [];
    return containersCache;
  }
  const gen = containersCacheGen;
  try {
    const identities = await api.query({});
    const result = (Array.isArray(identities) ? identities : [])
      .map(normalizeContainer)
      .filter(Boolean);
    if (gen === containersCacheGen) {
      containersCache = result;
    }
    return result;
  } catch (error) {
    return [];
  }
}

function containersByCookieStore(containers) {
  return new Map((Array.isArray(containers) ? containers : []).map((container) => [container.cookieStoreId, container]));
}

async function containersForSearch() {
  const containers = await getContainers();
  return { ok: true, containers: containers.map((container) => ({ ...container })) };
}

function normalizeLens(lens) {
  if (!isRecord(lens) || typeof lens.id !== "string" || typeof lens.name !== "string") {
    return null;
  }
  const triggers = isRecord(lens.triggers) ? lens.triggers : {};
  return {
    id: lens.id,
    name: lens.name,
    icon: typeof lens.icon === "string" && lens.icon ? lens.icon : "target",
    color: typeof lens.color === "string" ? lens.color : null,
    groupSelectors: normalizedSelectors(lens.groupSelectors),
    triggers: {
      appleFocusIds: normalizedTriggerStrings(triggers.appleFocusIds),
      calendarPatterns: normalizedTriggerStrings(triggers.calendarPatterns),
    },
    createdAt: typeof lens.createdAt === "number" ? lens.createdAt : Date.now(),
    updatedAt: typeof lens.updatedAt === "number" ? lens.updatedAt : Date.now(),
    ...(isRecord(lens.migratedFrom) && Array.isArray(lens.migratedFrom.focusIds)
      ? { migratedFrom: { focusIds: lens.migratedFrom.focusIds.filter((id) => typeof id === "string") } }
      : {}),
  };
}

// Resolves once the lens model is safe to read and write. When startup migration
// failed outright, storage may have recovered since: retry it here (once per
// caller wave) and refuse the access if it still cannot complete.
async function ensureLensMigration() {
  await lensMigrationReady;
  if (lensMigrationError === null) {
    return;
  }
  if (lensMigrationRetry === null) {
    lensMigrationRetry = (async () => {
      try {
        await migrateToLensesV2();
        lensMigrationError = null;
      } catch (error) {
        lensMigrationError = error;
      } finally {
        lensMigrationRetry = null;
      }
    })();
  }
  await lensMigrationRetry;
  if (lensMigrationError !== null) {
    const failure = new Error("Lens migration has not completed; lenses are unavailable.");
    failure.code = "migration_pending";
    failure.cause = lensMigrationError;
    throw failure;
  }
}

async function getLenses() {
  await ensureLensMigration();
  const stored = await browser.storage.local.get("lenses");
  return Array.isArray(stored.lenses) ? stored.lenses.map(normalizeLens).filter(Boolean) : [];
}

async function saveLenses(arr) {
  await ensureLensMigration();
  await browser.storage.local.set({ lenses: Array.isArray(arr) ? arr.map(normalizeLens).filter(Boolean) : [] });
}

function generateLensId() {
  return `lens_${Math.random().toString(36).slice(2, 10) || Date.now().toString(36)}`;
}

function isPersistedView(view) {
  return isRecord(view) && (view.kind === "all" || (view.kind === "lens" && typeof view.lensId === "string"));
}

// A stored view pointing at a lens that no longer exists is not usable: the UI
// shows a phantom lens and every activation fails with missing_lens. Resolve it
// to All groups, which is where a deleted-lens cleanup would have landed.
function resolvableView(view, storedLenses) {
  if (!isPersistedView(view)) {
    return { kind: "all" };
  }
  if (view.kind !== "lens") {
    return view;
  }
  const exists = Array.isArray(storedLenses) &&
    storedLenses.some((lens) => isRecord(lens) && lens.id === view.lensId);
  return exists ? view : { kind: "all" };
}

async function getActiveView() {
  const stored = await browser.storage.local.get(["activeView", "lenses"]);
  return resolvableView(stored.activeView, stored.lenses);
}

async function setActiveView(view, lastActivation) {
  if (!isPersistedView(view)) {
    return;
  }
  await browser.storage.local.set({
    activeView: view,
    [TIMED_SESSION_KEY]: lastActivation && isRecord(lastActivation.timedSession) ? lastActivation.timedSession : null,
    lastActivation: {
      trigger: lastActivation && typeof lastActivation.trigger === "string" ? lastActivation.trigger : "manual",
      ...(lastActivation && typeof lastActivation.triggerId === "string" ? { triggerId: lastActivation.triggerId } : {}),
      at: Date.now(),
    },
  });
  if (!lastActivation || !lastActivation.timedSession) {
    bestEffort(browser.alarms.clear(TIMED_SESSION_ALARM), "Timed alarm clear failed:");
  }
}

function viewKey(view) {
  if (!isRecord(view)) return "all";
  if (view.kind === "lens") return `lens:${view.lensId}`;
  return view.kind || "all";
}

async function recordActivationSession(view, lastActivation, snapshot = null) {
  if (!isPersistedView(view)) return;
  const now = Date.now();
  const stored = snapshot || await browser.storage.local.get([
    FOCUS_SESSION_HISTORY_KEY,
    "activeView",
    "lastActivation",
    "expandedGroups",
    "collapsedGroups",
  ]);
  await browser.storage.local.set({ [FOCUS_SESSION_HISTORY_KEY]: activationSessionHistory(view, lastActivation, stored, now) });
}

function activationSessionHistory(view, lastActivation, stored, now = Date.now()) {
  const history = Array.isArray(stored[FOCUS_SESSION_HISTORY_KEY]) ? stored[FOCUS_SESSION_HISTORY_KEY].filter(isRecord) : [];
  const previousView = isPersistedView(stored.activeView) ? stored.activeView : null;
  const previousActivation = isRecord(stored.lastActivation) ? stored.lastActivation : {};
  const previousStartedAt = typeof previousActivation.at === "number" ? previousActivation.at : null;
  if (previousView && previousStartedAt && (viewKey(previousView) !== viewKey(view) ||
      previousActivation.trigger === "timed" || lastActivation.trigger === "timed")) {
    history.push({
      view: previousView,
      trigger: typeof previousActivation.trigger === "string" ? previousActivation.trigger : "manual",
      ...(typeof previousActivation.triggerId === "string" ? { triggerId: previousActivation.triggerId } : {}),
      startedAt: previousStartedAt,
      endedAt: now,
      expandedGroups: Array.isArray(stored.expandedGroups) ? stored.expandedGroups.filter((item) => typeof item === "string") : [],
      collapsedGroups: Array.isArray(stored.collapsedGroups) ? stored.collapsedGroups.filter((item) => typeof item === "string") : [],
    });
  }
  if (history.length > MAX_FOCUS_SESSION_HISTORY) {
    history.splice(0, history.length - MAX_FOCUS_SESSION_HISTORY);
  }
  return history;
}


async function getAutomationFallback() {
  const stored = await browser.storage.local.get(["automationFallback", "lenses"]);
  return resolvableView(stored.automationFallback, stored.lenses);
}

function normalizeWindowProfile(value) {
  if (!isRecord(value)) return { kind: "default" };
  if (value.kind === "none") return { kind: "none" };
  if (value.kind === "lens" && typeof value.lensId === "string") return { kind: "lens", lensId: value.lensId };
  return { kind: "default" };
}

function getWindowProfile(windowId) {
  return typeof windowId === "number" ? (windowProfileOverrides.get(windowId) || { kind: "default" }) : { kind: "default" };
}

async function handleWindowProfileSet(message) {
  if (!message || typeof message.windowId !== "number") {
    return { ok: false, error: "missing_window" };
  }
  await sessionStateReady;
  const profile = normalizeWindowProfile(message.profile);
  if (profile.kind === "default") {
    windowProfileOverrides.delete(message.windowId);
  } else {
    windowProfileOverrides.set(message.windowId, profile);
  }
  await persistSessionWindowState();
  return { ok: true, profile: getWindowProfile(message.windowId) };
}

// Shape alone is not enough: a hand-edited or corrupted backup can carry
// "25:99", which minutesForTime would happily turn into a window boundary
// beyond the end of the day.
function normalizedClockTime(value, fallback) {
  if (typeof value !== "string" || !/^\d{2}:\d{2}$/.test(value)) {
    return fallback;
  }
  const hours = Number(value.slice(0, 2));
  const minutes = Number(value.slice(3, 5));
  return hours <= 23 && minutes <= 59 ? value : fallback;
}

function normalizeLensSchedules(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter(isRecord)
    .map((schedule) => ({
      lensId: typeof schedule.lensId === "string" ? schedule.lensId : "",
      enabled: schedule.enabled === true,
      days: Array.isArray(schedule.days)
        ? [...new Set(schedule.days.filter((day) => Number.isInteger(day) && day >= 0 && day <= 6))]
        : [],
      start: normalizedClockTime(schedule.start, "09:00"),
      end: normalizedClockTime(schedule.end, "17:00"),
    }))
    .filter((schedule) => schedule.lensId);
}

async function getLensSchedules() {
  const stored = await browser.storage.local.get("lensSchedules");
  return normalizeLensSchedules(stored.lensSchedules);
}

function syncStorageArea() {
  if (
    browser.storage &&
    browser.storage.sync &&
    typeof browser.storage.sync.get === "function" &&
    typeof browser.storage.sync.set === "function" &&
    typeof browser.storage.sync.remove === "function"
  ) {
    return browser.storage.sync;
  }
  return null;
}

function isQuotaExceeded(error) {
  const name = error && typeof error.name === "string" ? error.name : "";
  const message = error && typeof error.message === "string" ? error.message : "";
  return name.includes("Quota") || /quota/i.test(message);
}

function syncErrorMessage(error, fallback) {
  if (error && typeof error.message === "string" && error.message.trim()) {
    return error.message.trim();
  }
  return fallback;
}

async function setLensSyncLastError(message) {
  try {
    await browser.storage.local.set({ [SYNC_LAST_ERROR_KEY]: typeof message === "string" ? message : "" });
  } catch (error) {
    console.error("Lens sync error state failed:", error);
  }
}

// Distinguishes "Sync read failed" from "Sync holds nothing": callers that use
// the remote snapshot to decide what to delete must not treat a failed read as
// an empty remote inventory.
async function safeSyncGetResult(keys) {
  const sync = syncStorageArea();
  if (!sync) {
    return { ok: false, unavailable: true, values: null };
  }
  return sync.get(keys)
    .then((values) => ({ ok: true, unavailable: false, values }))
    .catch((error) => {
      setLensSyncLastError(syncErrorMessage(error, "Firefox Sync read failed.")).catch(() => {});
      return { ok: false, unavailable: false, values: null };
    });
}

async function safeSyncGet(keys) {
  const result = await safeSyncGetResult(keys);
  return result.ok ? result.values : null;
}

async function safeSyncSet(values) {
  const sync = syncStorageArea();
  if (!sync || !isRecord(values) || Object.keys(values).length === 0) {
    return sync ? true : null;
  }
  return sync.set(values)
    .then(() => true)
    .catch((error) => {
      setLensSyncLastError(syncErrorMessage(error, "Firefox Sync write failed.")).catch(() => {});
      return false;
    });
}

async function safeSyncRemove(keys) {
  const sync = syncStorageArea();
  const list = Array.isArray(keys) ? keys.filter((key) => typeof key === "string" && key) : [];
  if (!sync || list.length === 0) {
    return sync ? true : null;
  }
  return sync.remove(list)
    .then(() => true)
    .catch((error) => {
      setLensSyncLastError(syncErrorMessage(error, "Firefox Sync removal failed.")).catch(() => {});
      return false;
    });
}

function normalizeLensSyncMeta(value) {
  return {
    lensOrderUpdatedAt: isRecord(value) && typeof value.lensOrderUpdatedAt === "number" ? value.lensOrderUpdatedAt : 0,
    prefsUpdatedAt: isRecord(value) && typeof value.prefsUpdatedAt === "number" ? value.prefsUpdatedAt : 0,
  };
}

function maxLensUpdatedAt(lenses) {
  return (Array.isArray(lenses) ? lenses : []).reduce((max, lens) => (
    lens && typeof lens.updatedAt === "number" && lens.updatedAt > max ? lens.updatedAt : max
  ), 0);
}

function lensSyncJsonSize(value) {
  try {
    return encodeURIComponent(JSON.stringify(value)).replace(/%[0-9A-F]{2}/g, "x").length;
  } catch (error) {
    return Number.POSITIVE_INFINITY;
  }
}

function scheduleByLensId(schedules) {
  const byId = new Map();
  for (const schedule of normalizeLensSchedules(schedules)) {
    byId.set(schedule.lensId, schedule);
  }
  return byId;
}

function normalizeSyncLensEntry(value) {
  if (!isRecord(value)) {
    return null;
  }
  const lens = normalizeLens(value.lens);
  if (!lens) {
    return null;
  }
  const schedule = value.schedule === null
    ? null
    : normalizeLensSchedules([{ ...(isRecord(value.schedule) ? value.schedule : {}), lensId: lens.id }])[0] || null;
  return { lens, schedule };
}

function normalizeSyncLensOrder(value) {
  if (!isRecord(value) || !Array.isArray(value.ids) || typeof value.updatedAt !== "number") {
    return null;
  }
  return {
    ids: value.ids.filter((id) => typeof id === "string" && id),
    updatedAt: value.updatedAt,
  };
}

function normalizeTabSearchShortcut(value) {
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

function normalizeSyncPrefs(value) {
  if (!isRecord(value) || typeof value.updatedAt !== "number") {
    return null;
  }
  return {
    aiGroupingPrompt: typeof value.aiGroupingPrompt === "string" ? value.aiGroupingPrompt.slice(0, AI_GROUPING_PROMPT_MAX) : "",
    tabSearchShortcut: normalizeTabSearchShortcut(value.tabSearchShortcut),
    updatedAt: value.updatedAt,
  };
}

function queueLensSyncPushFromLocalChange(changes) {
  lensSyncMutationSeq += 1;
  if (changes.lenses) {
    pendingLensSyncOrder = true;
    const oldIds = new Set(normalizeLensesFromStorageChange(changes.lenses.oldValue).map((lens) => lens.id));
    const newIds = new Set(normalizeLensesFromStorageChange(changes.lenses.newValue).map((lens) => lens.id));
    for (const id of newIds) {
      pendingLensSyncIds.add(id);
      pendingLensSyncRemovedIds.delete(id);
    }
    for (const id of oldIds) {
      if (!newIds.has(id)) {
        pendingLensSyncRemovedIds.add(id);
        pendingLensSyncIds.delete(id);
      }
    }
  }
  if (changes.lensSchedules) {
    const oldSchedules = scheduleByLensId(changes.lensSchedules.oldValue);
    const newSchedules = scheduleByLensId(changes.lensSchedules.newValue);
    for (const id of new Set([...oldSchedules.keys(), ...newSchedules.keys()])) {
      pendingLensSyncIds.add(id);
    }
  }
  if (changes.aiGroupingPrompt || changes.tabSearchShortcut) {
    pendingLensSyncPrefs = true;
  }
}

function normalizeLensesFromStorageChange(value) {
  return Array.isArray(value) ? value.map(normalizeLens).filter(Boolean) : [];
}

function recordLocalLensSyncTimestamps(changes) {
  if (applyingInboundLensSync || (!changes.lenses && !changes.aiGroupingPrompt && !changes.tabSearchShortcut)) {
    return Promise.resolve();
  }
  pendingLensSyncTimestampOrder ||= Boolean(changes.lenses);
  pendingLensSyncTimestampPrefs ||= Boolean(changes.aiGroupingPrompt || changes.tabSearchShortcut);
  if (lensSyncTimestampQueued) {
    return lensSyncQueue;
  }
  lensSyncTimestampQueued = true;
  const queued = enqueueLensSync(async () => {
    while (pendingLensSyncTimestampOrder || pendingLensSyncTimestampPrefs) {
      const updateOrder = pendingLensSyncTimestampOrder;
      const updatePrefs = pendingLensSyncTimestampPrefs;
      pendingLensSyncTimestampOrder = false;
      pendingLensSyncTimestampPrefs = false;
      const stored = await browser.storage.local.get(LENS_SYNC_META_KEY);
      const meta = normalizeLensSyncMeta(stored[LENS_SYNC_META_KEY]);
      const now = Date.now();
      const next = {
        ...meta,
        ...(updateOrder ? { lensOrderUpdatedAt: now } : {}),
        ...(updatePrefs ? { prefsUpdatedAt: now } : {}),
      };
      if (next.lensOrderUpdatedAt !== meta.lensOrderUpdatedAt || next.prefsUpdatedAt !== meta.prefsUpdatedAt) {
        await browser.storage.local.set({ [LENS_SYNC_META_KEY]: next });
      }
    }
  });
  return queued.finally(() => {
    lensSyncTimestampQueued = false;
    if (pendingLensSyncTimestampOrder || pendingLensSyncTimestampPrefs) {
      recordLocalLensSyncTimestamps({
        ...(pendingLensSyncTimestampOrder ? { lenses: {} } : {}),
        ...(pendingLensSyncTimestampPrefs ? { aiGroupingPrompt: {} } : {}),
      });
    }
  });
}

function scheduleLensSyncPush(options = {}) {
  if (!lensSyncEnabled || applyingInboundLensSync) {
    return;
  }
  if (options.all) {
    pendingLensSyncAll = true;
  }
  clearTimeout(lensSyncPushTimer);
  lensSyncPushTimer = setTimeout(() => {
    lensSyncPushTimer = null;
    pushLensSync().catch((error) => console.error("Lens sync push failed:", error));
  }, LENS_SYNC_PUSH_DEBOUNCE_MS);
}

function cancelLensSyncPush() {
  if (lensSyncPushTimer !== null) {
    clearTimeout(lensSyncPushTimer);
    lensSyncPushTimer = null;
  }
}

async function pushLensSync() {
  return enqueueLensSync(async () => {
    if (!lensSyncEnabled || applyingInboundLensSync || !syncStorageArea()) {
      return;
    }
    if (pendingInboundLensSyncApply) {
      // A newer remote snapshot still needs to land locally; pushing now would
      // publish the stale local state over it. Retry after the pull settles.
      scheduleLensSyncPush();
      return;
    }
    // Snapshot the pending state and the mutation counter together so we can
    // detect edits that arrive while the sync round-trip below is in flight.
    const startSeq = lensSyncMutationSeq;
    const all = pendingLensSyncAll;
    const idsToPush = all ? null : new Set(pendingLensSyncIds);
    const removedIds = all ? new Set() : new Set(pendingLensSyncRemovedIds);
    const pushPrefs = all || pendingLensSyncPrefs;
    const pushOrder = all || pendingLensSyncOrder || pendingLensSyncIds.size > 0 || pendingLensSyncRemovedIds.size > 0;
    const stored = await browser.storage.local.get([
      "lenses",
      "lensSchedules",
      AI_GROUPING_PROMPT_KEY,
      "tabSearchShortcut",
      LENS_SYNC_META_KEY,
    ]);
    const lenses = normalizeLensesFromStorageChange(stored.lenses);
    const lensById = new Map(lenses.map((lens) => [lens.id, lens]));
    const schedules = scheduleByLensId(stored.lensSchedules);
    const meta = normalizeLensSyncMeta(stored[LENS_SYNC_META_KEY]);
    const now = Date.now();
    const values = {};
    const removeKeys = [];
    const errors = [];

    if (pushOrder) {
      values.lensOrder = {
        ids: lenses.map((lens) => lens.id),
        updatedAt: meta.lensOrderUpdatedAt || maxLensUpdatedAt(lenses) || now,
      };
    }

    const lensIds = all ? lenses.map((lens) => lens.id) : [...idsToPush].filter((id) => lensById.has(id));
    for (const id of lensIds) {
      const lens = lensById.get(id);
      const item = { lens, schedule: schedules.get(id) || null };
      const key = `lens/${id}`;
      if (lensSyncJsonSize(item) > MAX_SYNC_LENS_ITEM_BYTES) {
        removeKeys.push(key);
        errors.push(`Lens "${lens.name}" is too large for Firefox Sync and was skipped.`);
        continue;
      }
      values[key] = item;
    }

    for (const id of removedIds) {
      removeKeys.push(`lens/${id}`);
    }

    let remoteInventoryFailed = false;
    if (all) {
      const remote = await safeSyncGetResult(null);
      if (remote.ok && remote.values) {
        const localIds = new Set(lenses.map((lens) => lens.id));
        for (const key of Object.keys(remote.values)) {
          if (key.startsWith("lens/") && !localIds.has(key.slice(5))) {
            removeKeys.push(key);
          }
        }
      } else if (!remote.ok && !remote.unavailable) {
        // A failed inventory read is not "no remote data": retiring the
        // full-push intent here would strand deleted lenses in Sync forever.
        remoteInventoryFailed = true;
      }
    }

    if (pushPrefs) {
      values.prefs = {
        aiGroupingPrompt: typeof stored[AI_GROUPING_PROMPT_KEY] === "string" ? stored[AI_GROUPING_PROMPT_KEY] : "",
        tabSearchShortcut: normalizeTabSearchShortcut(stored.tabSearchShortcut),
        updatedAt: meta.prefsUpdatedAt || now,
      };
    }

    const setOk = await safeSyncSet(values);
    const removeOk = await safeSyncRemove([...new Set(removeKeys)]);
    if (errors.length > 0) {
      await setLensSyncLastError(errors.join(" "));
    } else if (!remoteInventoryFailed && setOk !== false && removeOk !== false && (setOk === true || removeOk === true)) {
      await setLensSyncLastError("");
    }

    const setFailed = setOk === false;
    const removeFailed = removeOk === false;
    if (all) {
      // Only drop the full-push intent once both writes landed; a failed
      // set/remove must be retried, not silently forgotten (permanent desync).
      if (!setFailed && !removeFailed && !remoteInventoryFailed) {
        pendingLensSyncAll = false;
        pendingLensSyncIds.clear();
        pendingLensSyncRemovedIds.clear();
        pendingLensSyncOrder = false;
        pendingLensSyncPrefs = false;
      }
    } else {
      // Lens items, order, and prefs ride the single set(); removals ride the
      // single remove(). Clear each group only if its own write succeeded.
      if (!setFailed) {
        for (const id of idsToPush) pendingLensSyncIds.delete(id);
        if (pushOrder) pendingLensSyncOrder = false;
        if (pushPrefs) pendingLensSyncPrefs = false;
      }
      if (!removeFailed) {
        for (const id of removedIds) pendingLensSyncRemovedIds.delete(id);
      }
    }

    // A local edit landed while we were pushing; the cleanup above may have
    // cleared a flag for an id that was re-queued mid-push. Force a full
    // follow-up push so that edit is never dropped. A failed write likewise
    // leaves its pending items in place -- retry them rather than waiting for
    // the next local edit.
    if (lensSyncMutationSeq !== startSeq) {
      pendingLensSyncAll = true;
      scheduleLensSyncPush();
    } else if (setFailed || removeFailed || remoteInventoryFailed) {
      scheduleLensSyncPush();
    }
  });
}

function syncSnapshotsEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function pullLensSync() {
  return enqueueLensSync(pullLensSyncQueued);
}

async function pullLensSyncQueued() {
  if (!lensSyncEnabled || applyingInboundLensSync || !syncStorageArea()) {
    return false;
  }
  // An earlier pull may have committed an activeView reset whose expansion never
  // ran. Queue it now: this pull can legitimately return early with "nothing
  // changed" and would otherwise never retry the physical work.
  reconcilePendingViewActivation().catch((error) => console.error("Pending view reconcile failed:", error));
  const remote = await safeSyncGet(null);
  if (!remote) {
    return false;
  }
  const stored = await browser.storage.local.get([
    "lenses",
    "lensSchedules",
    "activeView",
    "lastActivation",
    TIMED_SESSION_KEY,
    FOCUS_SESSION_HISTORY_KEY,
    "expandedGroups",
    "collapsedGroups",
    "automationFallback",
    AI_GROUPING_PROMPT_KEY,
    "tabSearchShortcut",
    LENS_SYNC_META_KEY,
  ]);
  const localLenses = normalizeLensesFromStorageChange(stored.lenses);
  const localSchedules = normalizeLensSchedules(stored.lensSchedules);
  const meta = normalizeLensSyncMeta(stored[LENS_SYNC_META_KEY]);
  const remoteOrder = normalizeSyncLensOrder(remote.lensOrder);
  const remotePrefs = normalizeSyncPrefs(remote.prefs);
  const remoteEntries = new Map();
  for (const [key, value] of Object.entries(remote)) {
    if (!key.startsWith("lens/")) continue;
    const entry = normalizeSyncLensEntry(value);
    if (entry) {
      remoteEntries.set(entry.lens.id, entry);
    }
  }

  const localById = new Map(localLenses.map((lens) => [lens.id, lens]));
  const mergedById = new Map(localById);
  const mergedSchedules = scheduleByLensId(localSchedules);
  for (const [id, entry] of remoteEntries) {
    const local = localById.get(id);
    if (!local || entry.lens.updatedAt > local.updatedAt) {
      mergedById.set(id, entry.lens);
      if (entry.schedule) {
        mergedSchedules.set(id, entry.schedule);
      } else {
        mergedSchedules.delete(id);
      }
    } else if (entry.lens.updatedAt === local.updatedAt) {
      if (entry.schedule) {
        mergedSchedules.set(id, entry.schedule);
      } else if (remoteOrder && remoteOrder.ids.includes(id)) {
        mergedSchedules.delete(id);
      }
    }
  }

  const localOrderUpdatedAt = meta.lensOrderUpdatedAt || maxLensUpdatedAt(localLenses);
  let nextLenses = localLenses.map((lens) => mergedById.get(lens.id)).filter(Boolean);
  let nextMeta = { ...meta };
  if (remoteOrder && remoteOrder.updatedAt > localOrderUpdatedAt) {
    const ordered = [];
    let keptOutsideRemoteOrder = false;
    const used = new Set();
    for (const id of remoteOrder.ids) {
      const lens = mergedById.get(id);
      if (lens) {
        ordered.push(lens);
        used.add(id);
      }
    }
    for (const lens of localLenses) {
      if (used.has(lens.id)) continue;
      if (lens.updatedAt > remoteOrder.updatedAt) {
        const merged = mergedById.get(lens.id);
        if (merged) {
          ordered.push(merged);
          used.add(lens.id);
          keptOutsideRemoteOrder = true;
        }
      } else {
        mergedById.delete(lens.id);
        mergedSchedules.delete(lens.id);
      }
    }
    for (const [id, entry] of remoteEntries) {
      if (!used.has(id) && entry.lens.updatedAt > remoteOrder.updatedAt) {
        ordered.push(entry.lens);
        used.add(id);
        keptOutsideRemoteOrder = true;
      }
    }
    nextLenses = ordered;
    nextMeta.lensOrderUpdatedAt = keptOutsideRemoteOrder ? Math.max(remoteOrder.updatedAt, maxLensUpdatedAt(ordered)) : remoteOrder.updatedAt;
  } else {
    const used = new Set(nextLenses.map((lens) => lens.id));
    let appendedNewerLens = false;
    for (const [id, lens] of mergedById) {
      if (!used.has(id) && lens.updatedAt > localOrderUpdatedAt) {
        nextLenses.push(lens);
        used.add(id);
        appendedNewerLens = true;
      }
    }
    if (appendedNewerLens) {
      nextMeta.lensOrderUpdatedAt = Math.max(localOrderUpdatedAt, maxLensUpdatedAt(nextLenses));
    }
  }

  const retainedIds = new Set(nextLenses.map((lens) => lens.id));
  const nextSchedules = [...mergedSchedules.values()].filter((schedule) => retainedIds.has(schedule.lensId));
  // A remote deletion of the selected lens must not leave a phantom reference:
  // reset it in the same write and expand the groups it had collapsed.
  const storedActiveView = isPersistedView(stored.activeView) ? stored.activeView : null;
  const storedFallback = isPersistedView(stored.automationFallback) ? stored.automationFallback : null;
  const activeViewOrphaned = Boolean(storedActiveView && storedActiveView.kind === "lens" && !retainedIds.has(storedActiveView.lensId));
  const fallbackOrphaned = Boolean(storedFallback && storedFallback.kind === "lens" && !retainedIds.has(storedFallback.lensId));
  const localPrefsUpdatedAt = meta.prefsUpdatedAt || 0;
  const localPrompt = typeof stored[AI_GROUPING_PROMPT_KEY] === "string" ? stored[AI_GROUPING_PROMPT_KEY] : "";
  const localShortcut = normalizeTabSearchShortcut(stored.tabSearchShortcut);
  const values = {};
  if (!syncSnapshotsEqual(nextLenses, localLenses)) {
    values.lenses = nextLenses;
  }
  if (!syncSnapshotsEqual(nextSchedules, localSchedules)) {
    values.lensSchedules = nextSchedules;
  }
  if (activeViewOrphaned) {
    values.activeView = { kind: "all" };
    values[TIMED_SESSION_KEY] = null;
    values.lastActivation = { trigger: "external", at: Date.now() };
    values[FOCUS_SESSION_HISTORY_KEY] = activationSessionHistory({ kind: "all" }, values.lastActivation, stored);
    // Expanding the deleted lens's groups happens after this commit. Record the
    // intent in the same write: once activeView says All, no later pull detects
    // an orphan, so without this the groups stay collapsed permanently.
    values[PENDING_VIEW_RECONCILE_KEY] = { view: { kind: "all" }, at: values.lastActivation.at };
  }
  if (fallbackOrphaned) {
    values.automationFallback = { kind: "all" };
  }
  if (remotePrefs && remotePrefs.updatedAt > localPrefsUpdatedAt) {
    if (remotePrefs.aiGroupingPrompt !== localPrompt) {
      values[AI_GROUPING_PROMPT_KEY] = remotePrefs.aiGroupingPrompt;
    }
    if (!syncSnapshotsEqual(remotePrefs.tabSearchShortcut, localShortcut)) {
      values.tabSearchShortcut = remotePrefs.tabSearchShortcut;
    }
    nextMeta.prefsUpdatedAt = remotePrefs.updatedAt;
  }
  if (!syncSnapshotsEqual(nextMeta, meta)) {
    values[LENS_SYNC_META_KEY] = nextMeta;
  }
  if (Object.keys(values).length === 0) {
    return false;
  }
  // Compare-and-swap: a local lens/schedule/pref edit may have landed while we
  // built this merge from a now-stale snapshot. Re-read the user-editable keys
  // and bail rather than clobber the fresh edit; that edit's own push re-syncs
  // and re-triggers a pull that merges cleanly. No await sits between this read
  // and the set below, so the check and apply are atomic.
  const current = await browser.storage.local.get([
    "lenses",
    "lensSchedules",
    "activeView",
    "lastActivation",
    TIMED_SESSION_KEY,
    FOCUS_SESSION_HISTORY_KEY,
    AI_GROUPING_PROMPT_KEY,
    "tabSearchShortcut",
  ]);
  if (
    !syncSnapshotsEqual(current.lenses, stored.lenses) ||
    !syncSnapshotsEqual(current.lensSchedules, stored.lensSchedules) ||
    !syncSnapshotsEqual(current[AI_GROUPING_PROMPT_KEY], stored[AI_GROUPING_PROMPT_KEY]) ||
    !syncSnapshotsEqual(current.tabSearchShortcut, stored.tabSearchShortcut)
    || (activeViewOrphaned && (
      !syncSnapshotsEqual(current.activeView, stored.activeView) ||
      !syncSnapshotsEqual(current.lastActivation, stored.lastActivation) ||
      !syncSnapshotsEqual(current[TIMED_SESSION_KEY], stored[TIMED_SESSION_KEY]) ||
      !syncSnapshotsEqual(current[FOCUS_SESSION_HISTORY_KEY], stored[FOCUS_SESSION_HISTORY_KEY])
    ))
  ) {
    return false;
  }
  applyingInboundLensSync = true;
  const echo = recordInboundSyncEcho(values);
  try {
    await browser.storage.local.set(values);
  } catch (error) {
    forgetInboundSyncEcho(echo);
    pendingInboundLensSyncApply = true;
    await setLensSyncLastError(syncErrorMessage(error, "Applying synced lenses failed."));
    scheduleInboundLensSyncRetry();
    return false;
  } finally {
    applyingInboundLensSync = false;
  }
  pendingInboundLensSyncApply = false;
  inboundLensSyncRetryAttempts = 0;
  if (activeViewOrphaned) {
    reconcilePendingViewActivation().catch((error) => console.error("Pending view reconcile failed:", error));
  }
  return true;
}

// Consumes the physical-view work recorded by an interrupted or failed view
// commit. Runs at startup and at the head of every Sync pull, so a crash or a
// rejected tabGroups.query during expansion is retried by the next healthy pass
// instead of being swallowed by "nothing changed". It runs on the activation
// queue, so the supersede check and the activation it guards cannot interleave
// with a manual or automation switch.
function reconcilePendingViewActivation() {
  return enqueueFocusWork(async () => {
    let stored;
    try {
      stored = await browser.storage.local.get([PENDING_VIEW_RECONCILE_KEY, "activeView", "lastActivation", "lenses"]);
    } catch (error) {
      console.error("Pending view reconcile read failed:", error);
      return;
    }
    const pending = stored[PENDING_VIEW_RECONCILE_KEY];
    if (!isRecord(pending) || !isPersistedView(pending.view)) {
      return;
    }
    // Anything the user or automation activated since supersedes the owed work:
    // that activation did its own expand/collapse, and re-applying the reset
    // would overwrite its trigger (and with it the manual-override guards).
    const current = resolvableView(stored.activeView, stored.lenses);
    const lastTrigger = isRecord(stored.lastActivation) ? stored.lastActivation.trigger : null;
    if (viewKey(current) !== viewKey(pending.view) || lastTrigger !== "external") {
      await clearPendingViewActivation();
      return;
    }
    try {
      const applied = await activateView(pending.view, { trigger: "external" });
      if (applied === false) {
        return;
      }
    } catch (error) {
      console.error("Pending view reconcile failed:", error);
      return;
    }
    await clearPendingViewActivation();
  });
}

async function clearPendingViewActivation() {
  try {
    await browser.storage.local.set({ [PENDING_VIEW_RECONCILE_KEY]: null });
  } catch (error) {
    console.error("Pending view reconcile clear failed:", error);
  }
}

async function reconcileLensSync() {
  if (!lensSyncEnabled || !syncStorageArea()) {
    return;
  }
  await pullLensSync();
  pendingLensSyncAll = true;
  await pushLensSync();
}

function minutesForTime(value) {
  const [hours, minutes] = value.split(":").map((part) => Number.parseInt(part, 10));
  if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return 0;
  return hours * 60 + minutes;
}

function scheduleMatchesNow(schedule, now = new Date()) {
  if (!schedule.enabled) return false;
  const current = now.getHours() * 60 + now.getMinutes();
  const start = minutesForTime(schedule.start);
  const end = minutesForTime(schedule.end);
  const overnight = start > end;
  const inWindow = overnight ? current >= start || current < end : current >= start && current < end;
  if (!inWindow) return false;
  if (schedule.days.length === 0) return true;
  // schedule.days selects the day the window OPENS, so the tail of an overnight
  // window (after midnight) belongs to the previous day's selection -- matching
  // scheduleWindowStartMs, which already dates that tail back a day.
  const day = overnight && current < end ? (now.getDay() + 6) % 7 : now.getDay();
  return schedule.days.includes(day);
}

// A matching schedule fires only when nothing has activated a view since the
// schedule window opened: the first tick inside the window applies the lens
// once, and any later manual/automation switch wins for the rest of the
// window. Without this edge-trigger the minute tick would yank the user back
// and overwrite lastActivation.at, destroying session history durations.
function scheduleWindowStartMs(schedule, now) {
  const start = minutesForTime(schedule.start);
  const end = minutesForTime(schedule.end);
  const current = now.getHours() * 60 + now.getMinutes();
  const startDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (start > end && current < end) {
    // Overnight window entered yesterday.
    startDay.setDate(startDay.getDate() - 1);
  }
  return startDay.getTime() + start * 60000;
}

async function handleScheduleTick(now = new Date()) {
  const schedules = await getLensSchedules();
  const match = schedules.find((schedule) => scheduleMatchesNow(schedule, now));
  if (!match) {
    return;
  }
  const stored = await browser.storage.local.get("lastActivation");
  const lastActivation = isRecord(stored.lastActivation) ? stored.lastActivation : {};
  if (typeof lastActivation.at === "number" && lastActivation.at >= scheduleWindowStartMs(match, now)) {
    return;
  }
  await activateView({ kind: "lens", lensId: match.lensId }, { trigger: "schedule", triggerId: match.lensId });
}

// The minute tick only exists while at least one schedule is enabled; an
// unconditional periodic alarm would wake the event page forever for a
// feature most installs never opt into.
let scheduleAlarmSyncQueue = Promise.resolve();
let scheduleAlarmRetryTimer = null;
let scheduleAlarmRetryAttempts = 0;
const MAX_SCHEDULE_ALARM_RETRIES = 3;

function syncScheduleAlarm() {
  const queued = scheduleAlarmSyncQueue.catch(() => {}).then(async () => {
    const schedules = await getLensSchedules();
    if (schedules.some((schedule) => schedule.enabled)) {
      await browser.alarms.create(SCHEDULE_ALARM_NAME, { periodInMinutes: 1 });
    } else {
      await browser.alarms.clear(SCHEDULE_ALARM_NAME);
    }
  });
  scheduleAlarmSyncQueue = queued.catch(() => {});
  queued.then(
    () => {
      scheduleAlarmRetryAttempts = 0;
      if (scheduleAlarmRetryTimer !== null) {
        clearTimeout(scheduleAlarmRetryTimer);
        scheduleAlarmRetryTimer = null;
      }
    },
    (error) => {
      console.error("Schedule alarm reconciliation error:", error);
      if (scheduleAlarmRetryAttempts >= MAX_SCHEDULE_ALARM_RETRIES || scheduleAlarmRetryTimer !== null) {
        return;
      }
      scheduleAlarmRetryAttempts += 1;
      scheduleAlarmRetryTimer = setTimeout(() => {
        scheduleAlarmRetryTimer = null;
        syncScheduleAlarm().catch(() => {});
      }, 1000 * scheduleAlarmRetryAttempts);
    },
  );
  return queued;
}

function titleSelectorMatcher(selectors) {
  const exact = new Set();
  const globValues = [];
  const regexes = [];
  for (const selector of normalizedSelectors(selectors)) {
    if (selector.type === "glob") {
      globValues.push(selector.value);
    } else if (selector.type === "title") {
      exact.add(selector.value);
    } else if (selector.type === "regex") {
      regexes.push(safeTitleRegex(selector.value));
    }
  }
  const globMatches = buildTitleMatcher(globValues);
  return (title) => exact.has(title) || globMatches(title) ||
    regexes.some((regex) => regex.test(typeof title === "string" ? title.slice(0, 512) : ""));
}

function webUrlHost(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.hostname.toLowerCase() : "";
  } catch (error) {
    return "";
  }
}

async function selectorMatcherForGroups(selectors, groups, suppliedTabs = null) {
  const normalized = normalizedSelectors(selectors);
  const titleMatches = titleSelectorMatcher(normalized);
  const colors = new Set(normalized.filter((selector) => selector.type === "color").map((selector) => selector.value));
  const hosts = new Set(normalized.filter((selector) => selector.type === "urlHost").map((selector) => selector.value));
  const containerNames = new Set(normalized.filter((selector) => selector.type === "container")
    .map((selector) => selector.value.toLowerCase()));
  const matchingStoreIds = new Set();
  if (containerNames.size > 0) {
    for (const container of await getContainers()) {
      if (containerNames.has(container.name.toLowerCase())) matchingStoreIds.add(container.cookieStoreId);
    }
  }
  const memberMatches = new Set();
  if (hosts.size > 0 || matchingStoreIds.size > 0) {
    const candidateGroupIds = new Set((groups || []).map((group) => group.id));
    const windowIds = [...new Set((groups || []).map((group) => group.windowId).filter((id) => typeof id === "number"))];
    const tabs = suppliedTabs || (await Promise.all(windowIds.map((windowId) => browser.tabs.query({ windowId })))).flat();
    for (const tab of tabs) {
      if (!candidateGroupIds.has(tab.groupId)) continue;
      const host = webUrlHost(tab.url);
      if (matchingStoreIds.has(tab.cookieStoreId) || hosts.has(host)) memberMatches.add(tab.groupId);
    }
  }
  return (group) => titleMatches(group.title) || colors.has(group.color) || memberMatches.has(group.id);
}

// savedIn annotations use the full activation semantics for every selector type.
async function lensesMatchingGroups(lenses, groups, tabs = null) {
  const list = Array.isArray(lenses) ? lenses : [];
  const matchers = [];
  for (const lens of list) {
    matchers.push(await selectorMatcherForGroups(lens.groupSelectors, groups, tabs));
  }
  return (Array.isArray(groups) ? groups : []).map((group) =>
    list.filter((lens, index) => matchers[index](group)).map((lens) => lens.name)
  );
}

function selectorsFromTitles(titles) {
  return normalizedSelectors(titles.filter((title) => typeof title === "string").map((title) => ({
    type: isGlobPattern(title) ? "glob" : "title",
    value: title,
  })));
}

function selectorSetKey(selectors) {
  return normalizedSelectors(selectors)
    .map((selector) => `${selector.type}:${selector.value}`)
    .sort()
    .join("\n");
}

function readableFallbackName(id) {
  const tail = id.split(".").filter(Boolean).pop() || id;
  return tail
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

async function migrateToLensesV2() {
  let lastError;
  for (let attempt = 1; attempt <= LENS_MIGRATION_MAX_ATTEMPTS; attempt += 1) {
    try {
      return await migrateToLensesV2Once();
    } catch (error) {
      lastError = error;
      if (attempt < LENS_MIGRATION_MAX_ATTEMPTS) {
        console.warn(`Lens migration attempt ${attempt} failed; retrying.`, error);
      }
    }
  }
  throw lastError;
}

async function migrateToLensesV2Once() {
  const stored = await browser.storage.local.get(null);
  if (!hasOwn(stored, LEGACY_MAP_KEY) || stored.schemaVersion === 2) {
    return;
  }
  const now = Date.now();
  const legacy = isRecord(stored[LEGACY_MAP_KEY]) ? stored[LEGACY_MAP_KEY] : {};
  const catalog = isRecord(stored.focusCatalog) ? stored.focusCatalog : {};
  // Lenses can reach storage while this migration is still owed: a Firefox Sync
  // pull and an Options settings import write `lenses` directly. Keep them, and
  // leave a legacy Focus id to the lens that already claims it.
  const existing = normalizeLensesFromStorageChange(stored.lenses);
  const claimedFocusIds = new Set(existing.flatMap((lens) => lens.triggers.appleFocusIds));
  const merged = new Map();
  const ignoredAppleFocusIds = [];

  for (const [id, value] of Object.entries(legacy)) {
    if (claimedFocusIds.has(id)) {
      continue;
    }
    const titles = normalizeTitles(value);
    if (titles.length === 0) {
      if (Array.isArray(value) && value.length === 0) {
        ignoredAppleFocusIds.push(id);
      }
      continue;
    }
    const selectors = selectorsFromTitles(titles);
    const key = selectorSetKey(selectors);
    const catalogEntry = isRecord(catalog[id]) ? catalog[id] : {};
    let lens = merged.get(key);
    if (!lens) {
      lens = {
        id: generateLensId(),
        name: typeof catalogEntry.name === "string" && catalogEntry.name ? catalogEntry.name : readableFallbackName(id),
        icon: typeof catalogEntry.icon === "string" && catalogEntry.icon ? catalogEntry.icon : "target",
        color: typeof catalogEntry.color === "string" ? catalogEntry.color : null,
        groupSelectors: selectors,
        triggers: { appleFocusIds: [], calendarPatterns: [] },
        createdAt: now,
        updatedAt: now,
        migratedFrom: { focusIds: [] },
      };
      merged.set(key, lens);
    }
    lens.triggers.appleFocusIds.push(id);
    lens.migratedFrom.focusIds.push(id);
  }

  await browser.storage.local.set({
    lenses: [...existing, ...merged.values()],
    ignoredAppleFocusIds,
    legacyFocusMappingsBackup: stored[LEGACY_MAP_KEY],
    schemaVersion: 2,
  });
}

// A mapping entry containing * or ? is a glob: * matches any run of characters,
// ? matches exactly one. Plain entries match a tab-group title exactly.
function isGlobPattern(entry) {
  return /[*?]/.test(entry);
}

function globToRegExp(pattern, flags = "") {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const body = escaped.replace(/\\\*/g, ".*").replace(/\\\?/g, ".");
  return new RegExp(`^${body}$`, flags);
}

function buildTitleMatcher(titles, { caseInsensitive = false } = {}) {
  const exact = new Set();
  const globs = [];
  for (const entry of titles) {
    if (isGlobPattern(entry)) {
      try {
        globs.push(globToRegExp(entry, caseInsensitive ? "i" : ""));
      } catch (error) {
        console.error("Invalid title selector glob:", entry, error);
      }
    } else {
      exact.add(caseInsensitive ? entry.toLowerCase() : entry);
    }
  }
  return (title) => {
    const value = caseInsensitive ? title.toLowerCase() : title;
    return exact.has(value) || globs.some((re) => re.test(title));
  };
}

// MCC owns the Focus catalog (id -> {name, icon, color}); cache what it
// broadcasts so the options UI and the badge can show names without hardcoding.
async function mergeFocusCatalog(entries) {
  if (!isRecord(entries)) {
    return;
  }
  const stored = await browser.storage.local.get(["focusCatalog", "lenses"]);
  const catalog = isRecord(stored.focusCatalog) ? { ...stored.focusCatalog } : {};
  const linkedIds = new Set(
    normalizeLensesFromStorageChange(stored.lenses)
      .flatMap((lens) => lens.triggers.appleFocusIds)
      .filter(isFocusMetadataId),
  );
  let changed = false;
  for (const [id, entry] of Object.entries(entries)) {
    const name = isRecord(entry) && typeof entry.name === "string" ? entry.name : null;
    const icon = isRecord(entry) && typeof entry.icon === "string" ? entry.icon : "target";
    const color = isRecord(entry) && typeof entry.color === "string" ? entry.color : null;
    if (!isFocusMetadataId(id) || name === null ||
      name.length > MAX_FOCUS_CATALOG_NAME_LENGTH ||
      icon.length > MAX_FOCUS_CATALOG_ICON_LENGTH ||
      (color !== null && color.length > MAX_FOCUS_CATALOG_COLOR_LENGTH)) {
      continue;
    }
    catalog[id] = { name, icon, color };
    linkedIds.add(id);
    changed = true;
  }
  let count = Object.keys(catalog).length;
  for (const id of Object.keys(catalog)) {
    if (count <= MAX_FOCUS_METADATA_ENTRIES) break;
    if (linkedIds.has(id)) continue;
    delete catalog[id];
    count -= 1;
    changed = true;
  }
  if (changed) {
    await browser.storage.local.set({ focusCatalog: catalog });
  }
}

async function focusDisplayName(rawId) {
  if (rawId === null) {
    return null;
  }
  const stored = await browser.storage.local.get("focusCatalog");
  const catalog = isRecord(stored.focusCatalog) ? stored.focusCatalog : {};
  const entry = hasOwn(catalog, rawId) ? catalog[rawId] : undefined;
  return entry && typeof entry.name === "string" && entry.name ? entry.name : rawId;
}

async function findLensForAppleFocusId(rawId) {
  const lenses = await getLenses();
  return lenses.find((lens) => lens.triggers.appleFocusIds.includes(rawId)) || null;
}

async function notifyUnboundAppleFocus(rawId) {
  const focusName = await focusDisplayName(rawId);
  await setFocusBadge({ text: "?", color: "#D50000", title: `Tabloupe: ${focusName}` });
  await browser.storage.local.set({
    ...CLEAR_ACTION_DIAGNOSTICS,
    lastAction: "unmapped_focus_id",
    unmappedFocusId: rawId,
  });
  await notify({
    type: "basic",
    title: "Tabloupe",
    message: `Unbound automation mode ${focusName} — open options to bind it to a lens`,
  }, UNBOUND_APPLE_FOCUS_NOTIFICATION_ID);
}

// Ownership markers are what a later focus-off / event-gone envelope matches
// against, so losing one strands automation. The visible activation has already
// happened by the time we get here: retry once, then record the failure rather
// than rejecting the queued envelope.
async function persistTriggerMarker(key, value) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await browser.storage.local.set({ [key]: value });
      return true;
    } catch (error) {
      if (attempt > 0) {
        console.error("Automation ownership marker write failed:", error);
      }
    }
  }
  return false;
}

// The ownership marker is written after the activation it describes, so a crash
// or a storage failure in between leaves the marker missing (or still naming the
// previous trigger) while activeView and lastActivation are already durable.
// lastActivation then names the real owner, so it stands in for the marker and
// automation can still hand the view back instead of stranding the user in a
// collapsed lens. A finished hand-back also leaves lastActivation naming the
// trigger, but with the view already at the automation fallback: nothing is
// owed then, so a replayed off-envelope must not re-apply the fallback and a
// returning calendar event must still activate its lens again.
function ownedTriggerId(marker, stored, trigger) {
  const lastActivation = isRecord(stored.lastActivation) ? stored.lastActivation : {};
  if (lastActivation.trigger !== trigger ||
      typeof lastActivation.triggerId !== "string" ||
      lastActivation.triggerId === marker) {
    return marker;
  }
  const handedBack = viewKey(resolvableView(stored.activeView, stored.lenses)) ===
    viewKey(resolvableView(stored.automationFallback, stored.lenses));
  return handedBack ? marker : lastActivation.triggerId;
}

async function handleAppleFocusOff() {
  const stored = await browser.storage.local.get([
    "activeView",
    "lastActivation",
    "automationFallback",
    "lenses",
    LAST_APPLIED_APPLE_FOCUS_KEY,
  ]);
  const lastActivation = isRecord(stored.lastActivation) ? stored.lastActivation : {};
  const marker = typeof stored[LAST_APPLIED_APPLE_FOCUS_KEY] === "string"
    ? stored[LAST_APPLIED_APPLE_FOCUS_KEY]
    : null;
  const triggerId = ownedTriggerId(marker, stored, "appleFocus");
  if (typeof triggerId !== "string") {
    return;
  }
  if (lastActivation.trigger !== "appleFocus" || lastActivation.triggerId !== triggerId) {
    await persistTriggerMarker(LAST_APPLIED_APPLE_FOCUS_KEY, null);
    return;
  }
  const applied = await activateView(await getAutomationFallback(), { trigger: "appleFocus", triggerId });
  if (applied !== false) {
    await persistTriggerMarker(LAST_APPLIED_APPLE_FOCUS_KEY, null);
  }
}

async function handleAppleFocus(rawId) {
  if (rawId === null) {
    await handleAppleFocusOff();
    return;
  }
  const stored = await browser.storage.local.get(["lastActivation", LAST_APPLIED_APPLE_FOCUS_KEY]);
  const lastActivation = isRecord(stored.lastActivation) ? stored.lastActivation : {};
  if (rawId === stored[LAST_APPLIED_APPLE_FOCUS_KEY] && ["manual", "timed"].includes(lastActivation.trigger)) {
    return;
  }
  const lens = await findLensForAppleFocusId(rawId);
  if (!lens) {
    await notifyUnboundAppleFocus(rawId);
    return;
  }
  const applied = await activateView({ kind: "lens", lensId: lens.id }, { trigger: "appleFocus", triggerId: rawId });
  if (applied !== false) {
    await persistTriggerMarker(LAST_APPLIED_APPLE_FOCUS_KEY, rawId);
  }
}
// Returns null for a payload that is not a valid events array: an invalid frame
// must not be mistaken for "no events are active", which would hand the view
// back to the automation fallback on a producer/serialization glitch.
function normalizeCalendarEvents(value) {
  if (!Array.isArray(value)) {
    return null;
  }
  return value
    .filter(isRecord)
    .map((event) => {
      const id = typeof event.id === "string" ? event.id.trim() : "";
      const title = typeof event.title === "string" ? event.title : "";
      const start = typeof event.start === "string" ? event.start : "";
      const startMs = Date.parse(start);
      if (!id || !title || !start || !Number.isFinite(startMs)) {
        return null;
      }
      return { id, title, start, triggerId: `${id}|${start}`, startMs };
    })
    .filter(Boolean);
}

function calendarLensMatch(events, lenses) {
  const matchers = lenses
    .map((lens, lensIndex) => ({
      lens,
      lensIndex,
      matches: buildTitleMatcher(lens.triggers.calendarPatterns, { caseInsensitive: true }),
    }))
    .filter((entry) => entry.lens.triggers.calendarPatterns.length > 0);
  let best = null;
  for (const event of events) {
    for (const entry of matchers) {
      if (!entry.matches(event.title)) {
        continue;
      }
      if (!best ||
          event.startMs < best.event.startMs ||
          (event.startMs === best.event.startMs && entry.lensIndex < best.lensIndex)) {
        best = { event, lens: entry.lens, lensIndex: entry.lensIndex };
      }
      break;
    }
  }
  return best;
}

async function handleCalendarEvents(payload) {
  const events = normalizeCalendarEvents(isRecord(payload) ? payload.events : null);
  if (events === null) {
    return;
  }
  const [lenses, stored] = await Promise.all([
    getLenses(),
    browser.storage.local.get([
      "activeView",
      "lastActivation",
      "automationFallback",
      LAST_APPLIED_CALENDAR_TRIGGER_KEY,
    ]),
  ]);
  const lastActivation = isRecord(stored.lastActivation) ? stored.lastActivation : {};
  const marker = typeof stored[LAST_APPLIED_CALENDAR_TRIGGER_KEY] === "string"
    ? stored[LAST_APPLIED_CALENDAR_TRIGGER_KEY]
    : null;
  // Same recovery as the Apple Focus path: a lost marker write must not strand
  // the view, so the durable lastActivation stands in for it.
  const previousTriggerId = ownedTriggerId(marker, { ...stored, lenses }, "calendar");
  const match = calendarLensMatch(events, lenses);
  if (match) {
    if (match.event.triggerId === previousTriggerId) {
      if (marker !== previousTriggerId) {
        // Heal the marker so later envelopes do not have to re-derive it.
        await persistTriggerMarker(LAST_APPLIED_CALENDAR_TRIGGER_KEY, previousTriggerId);
      }
      return;
    }
    const applied = await activateView(
      { kind: "lens", lensId: match.lens.id },
      { trigger: "calendar", triggerId: match.event.triggerId }
    );
    if (applied !== false) {
      await persistTriggerMarker(LAST_APPLIED_CALENDAR_TRIGGER_KEY, match.event.triggerId);
    }
    return;
  }
  if (previousTriggerId === null) {
    return;
  }
  // Nothing matches any more. That covers both the owning event disappearing and
  // it still being present with a title that no longer matches its lens pattern:
  // either way calendar automation no longer owns the view.
  if (lastActivation.trigger !== "calendar" || lastActivation.triggerId !== previousTriggerId) {
    await persistTriggerMarker(LAST_APPLIED_CALENDAR_TRIGGER_KEY, null);
    return;
  }
  const applied = await activateView(
    await getAutomationFallback(),
    { trigger: "calendar", triggerId: previousTriggerId }
  );
  if (applied !== false) {
    await persistTriggerMarker(LAST_APPLIED_CALENDAR_TRIGGER_KEY, null);
  }
}


async function handleMessage(msg) {
  // MCC multiplexes several state subsystems on this socket (focus, bluetooth,
  // calendar, wireguard, ...), each wrapped in a StateEnvelope { type,
  // schemaVersion, ts, payload }. Apple Focus and Calendar envelopes optionally
  // trigger a lens; focusCatalog carries the id -> {name, icon, color} table.
  if (!isRecord(msg)) {
    return;
  }
  if (msg.type === "activateView") {
    await handleActivateViewEnvelope(msg);
    return;
  }
  if (msg.type === "createTabGroup") {
    await handleCreateTabGroupEnvelope(msg);
    return;
  }
  if (msg.type === "focusCatalog") {
    const payload = isRecord(msg.payload) ? msg.payload : {};
    await mergeFocusCatalog(payload.entries);
    return;
  }
  if (msg.type === "calendarEvents") {
    const deliver = typeof globalThis.deliverBusCalendarEvents === "function"
      ? globalThis.deliverBusCalendarEvents
      : handleCalendarEvents;
    await deliver(isRecord(msg.payload) ? msg.payload : {});
    return;
  }
  if (msg.type !== "focus") {
    return;
  }
  const payload = isRecord(msg.payload) ? msg.payload : {};
  const focus = payload.focus;
  let rawId = null;
  if (isRecord(focus) && typeof focus.id === "string") {
    rawId = focus.id;
    try {
      await mergeFocusCatalog({ [focus.id]: focus });
    } catch (error) {
      console.error("Focus catalog cache error:", error);
    }
  }

  try {
    await recordSeen(rawId);
  } catch (error) {
    console.error("Focus seen-state error:", error);
  }
  await handleAppleFocus(rawId);
}

async function sendAuthFrame(ws, hello) {
  const payload = isRecord(hello.payload) ? hello.payload : {};
  if (typeof payload.nonce !== "string" || !/^[0-9a-f]{32}$/.test(payload.nonce)) {
    await setPairingStatus(BUS_PAIRING_STATUSES.PAIRING_FAILED);
    ws.close();
    return;
  }
  const token = await getBusToken();
  if (!token) {
    await setPairingStatus(BUS_PAIRING_STATUSES.PAIRING_REQUIRED);
    ws.close();
    return;
  }
  if (!authCryptoAvailable()) {
    await setPairingStatus(BUS_PAIRING_STATUSES.PAIRING_FAILED);
    ws.close();
    return;
  }
  const clientNonce = randomHex(16);
  const nonce = payload.nonce;
  const mac = await hmacHex(token, `tabloupe-client|${nonce}|${clientNonce}`);
  const expectedServerMac = await hmacHex(token, `tabloupe-server|${clientNonce}|${nonce}`);
  socketAuthContext = { nonce, clientNonce, expectedServerMac };
  socketAuthState = BUS_AUTH_STATES.AWAITING_AUTH_OK;
  socketAuthTimer = setTimeout(() => {
    if (socket === ws && socketAuthState === BUS_AUTH_STATES.AWAITING_AUTH_OK) {
      setPairingStatus(BUS_PAIRING_STATUSES.PAIRING_FAILED).catch((error) => {
        console.error("Pairing status error:", error);
      });
      ws.close();
    }
  }, AUTH_OK_TIMEOUT_MS);
  ws.send(JSON.stringify({
    type: "auth",
    schemaVersion: 1,
    payload: { clientNonce, mac },
  }));
}

async function handleAuthOk(ws, msg) {
  if (msg.type === "authFail") {
    clearSocketAuthTimer();
    await setPairingStatus(BUS_PAIRING_STATUSES.PAIRING_FAILED);
    ws.close();
    return;
  }
  if (msg.type !== "authOk") {
    return;
  }
  const payload = isRecord(msg.payload) ? msg.payload : {};
  const expected = socketAuthContext && socketAuthContext.expectedServerMac;
  if (typeof payload.mac !== "string" || payload.mac !== expected) {
    clearSocketAuthTimer();
    await setPairingStatus(BUS_PAIRING_STATUSES.PAIRING_FAILED);
    ws.close();
    return;
  }
  clearSocketAuthTimer();
  socketAuthState = BUS_AUTH_STATES.AUTHENTICATED;
  socketAuthContext = null;
  reconnectDelay = MIN_RECONNECT_MS;
  await setPairingStatus(BUS_PAIRING_STATUSES.PAIRED);
  publishLensStateSoon();
}

function handleEstablishedFrame(ws, msg) {
  if (tryResolveGroupingResponse(msg)) {
    return;
  }
  const coalesceKey = msg.type === "focus" || msg.type === "focusCatalog" || msg.type === "calendarEvents"
    ? msg.type
    : null;
  enqueueFocusWork(() => {
    if (socket === ws) {
      return handleMessage(msg);
    }
    return undefined;
  }, { bus: true, coalesceKey }).then((result) => {
    if (isRecord(result) && result.dropped === true) {
      respondToDroppedBusFrame(msg);
    }
  }, (error) => {
    console.error("Focus message error:", error);
  });
}

async function handleSocketFrame(ws, event) {
  let msg;
  try {
    msg = JSON.parse(event.data);
  } catch (error) {
    return;
  }
  if (socket !== ws || !isRecord(msg)) {
    return;
  }
  if (socketAuthState === BUS_AUTH_STATES.UNAUTHENTICATED) {
    if (msg.type === "hello") {
      // Claim the handshake before awaiting storage/crypto so a following
      // daemon frame cannot be treated as an unauthenticated legacy frame.
      socketAuthState = BUS_AUTH_STATES.AWAITING_AUTH_OK;
      await sendAuthFrame(ws, msg);
      return;
    }
    // Pairing is opt-in: once a busToken is configured, every connection MUST
    // complete the HMAC handshake before sending anything else. Downgrading to
    // LEGACY here would let any local peer skip auth entirely just by omitting
    // `hello`, defeating the token. Only truly legacy daemons -- for a user who
    // never configured a token -- get the unauthenticated fallback.
    const token = await getBusToken();
    if (token) {
      await setPairingStatus(BUS_PAIRING_STATUSES.PAIRING_FAILED);
      ws.close();
      return;
    }
    socketAuthState = BUS_AUTH_STATES.LEGACY;
    await setPairingStatus(BUS_PAIRING_STATUSES.LEGACY);
    publishLensStateSoon();
    handleEstablishedFrame(ws, msg);
    return;
  }
  if (socketAuthState === BUS_AUTH_STATES.AWAITING_AUTH_OK) {
    await handleAuthOk(ws, msg);
    return;
  }
  handleEstablishedFrame(ws, msg);
}

async function connect() {
  if (socket && socket.readyState !== WebSocket.CLOSED) {
    return;
  }

  clearReconnectTimer();
  resetSocketAuthState();
  setConnectionState("reconnecting").catch((error) => {
    console.error("Connection state error:", error);
  });
  const ws = new WebSocket(WS_URL);
  socket = ws;

  ws.onopen = () => {
    if (socket !== ws) {
      return;
    }
    clearReconnectTimer();
    setConnectionState("connected").catch((error) => {
      console.error("Connection state error:", error);
    });
  };
  ws.onmessage = (event) => {
    handleSocketFrame(ws, event).catch((error) => {
      console.error("Bus message error:", error);
      if (socket === ws) {
        setPairingStatus(BUS_PAIRING_STATUSES.PAIRING_FAILED).catch((statusError) => {
          console.error("Pairing status error:", statusError);
        });
        ws.close();
      }
    });
  };

  ws.onclose = () => {
    if (socket === ws) {
      socket = null;
      resetSocketAuthState();
      rejectPendingGrouping(new Error(groupingUnavailableCode()));
      setConnectionState("reconnecting").catch((error) => {
        console.error("Connection state error:", error);
      });
      scheduleReconnect();
    }
  };
  ws.onerror = () => ws.close();
}

// Firefox briefly reports about:blank after tabs.create. Keep the requested URL
// until navigation completes so a second Restore cannot duplicate those tabs.
const pendingSnapshotTabs = new Map();

function snapshotUrl(value) {
  if (typeof value !== "string" || value.length > 8192) return "";
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password ? url.href : "";
  } catch (error) {
    return "";
  }
}

function normalizedSnapshots(value) {
  const entries = isRecord(value) ? Object.entries(value) : [];
  const snapshots = {};
  let bytes = 0;
  for (const [lensId, snapshot] of entries.sort((a, b) => (b[1]?.at || 0) - (a[1]?.at || 0))) {
    if (Object.keys(snapshots).length >= MAX_LENS_SNAPSHOTS) break;
    if (!isRecord(snapshot) || !Number.isFinite(snapshot.at) || !Array.isArray(snapshot.tabs)) continue;
    const tabs = snapshot.tabs.slice(0, MAX_SNAPSHOT_TABS).flatMap((tab) => {
      const url = snapshotUrl(tab && tab.url);
      if (!url) return [];
      return [{
        title: typeof tab.title === "string" ? tab.title.slice(0, 512) : "",
        url,
        groupTitle: typeof tab.groupTitle === "string" ? tab.groupTitle.slice(0, 512) : "",
        groupKey: typeof tab.groupKey === "string" ? tab.groupKey.slice(0, 128) : "",
        color: normalizeTabGroupColor(tab.color),
        pinned: tab.pinned === true,
      }];
    });
    const entry = { at: snapshot.at, tabs };
    const size = new TextEncoder().encode(JSON.stringify(entry)).length;
    if (bytes + size > MAX_SNAPSHOT_BYTES) continue;
    snapshots[lensId] = entry;
    bytes += size;
  }
  return snapshots;
}

async function snapshotWindow(windowId) {
  if (!Number.isInteger(windowId) || windowId < 0) return false;
  if (browser.windows && typeof browser.windows.get === "function") {
    const window = await browser.windows.get(windowId);
    return window.type === "normal" && !window.incognito;
  }
  return true;
}

async function handleLensSnapshotSave(msg) {
  if (!(await snapshotWindow(msg.windowId))) return { ok: false, error: "missing_window" };
  const lens = (await getLenses()).find((entry) => entry.id === msg.lensId);
  if (!lens) return { ok: false, error: "missing_lens" };
  const [groups, tabs, stored] = await Promise.all([
    browser.tabGroups.query({ windowId: msg.windowId }),
    browser.tabs.query({ windowId: msg.windowId }),
    browser.storage.local.get(LENS_SNAPSHOTS_KEY),
  ]);
  const matches = await selectorMatcherForGroups(lens.groupSelectors, groups, tabs);
  const matchingGroups = new Map(groups.filter(matches).map((group) => [group.id, group]));
  const captured = tabs.filter((tab) => matchingGroups.has(tab.groupId) && snapshotUrl(tab.url));
  if (captured.length > MAX_SNAPSHOT_TABS ||
      [...matchingGroups.values()].some((group) => typeof group.title === "string" && group.title.length > 512)) {
    return { ok: false, error: "snapshot_too_large" };
  }
  const snapshot = {
    at: Date.now(),
    tabs: captured.map((tab) => ({
      title: typeof tab.title === "string" ? tab.title.slice(0, 512) : "",
      url: snapshotUrl(tab.url),
      groupTitle: matchingGroups.get(tab.groupId).title || "",
      groupKey: String(tab.groupId),
      color: matchingGroups.get(tab.groupId).color,
      pinned: tab.pinned === true,
    })),
  };
  const previous = normalizedSnapshots(stored[LENS_SNAPSHOTS_KEY]);
  delete previous[lens.id];
  const snapshots = normalizedSnapshots({ [lens.id]: snapshot, ...previous });
  if (!snapshots[lens.id]) return { ok: false, error: "snapshot_too_large" };
  await browser.storage.local.set({ [LENS_SNAPSHOTS_KEY]: snapshots });
  return { ok: true, snapshot: snapshots[lens.id] };
}

async function handleLensSnapshotRestore(msg) {
  if (!(await snapshotWindow(msg.windowId))) return { ok: false, restored: 0, skipped: 0, error: "missing_window" };
  if (!(await getLenses()).some((lens) => lens.id === msg.lensId)) {
    return { ok: false, restored: 0, skipped: 0, error: "missing_lens" };
  }
  const stored = await browser.storage.local.get(LENS_SNAPSHOTS_KEY);
  const snapshot = normalizedSnapshots(stored[LENS_SNAPSHOTS_KEY])[msg.lensId];
  if (!snapshot) return { ok: false, restored: 0, skipped: 0, error: "missing_snapshot" };
  return withGroupingLock(msg.windowId, async () => {
    const existingByTitle = await tabGroupsByTitle(msg.windowId);
    const openTabs = await browser.tabs.query({ windowId: msg.windowId });
    const liveIds = new Set(openTabs.map((tab) => tab.id));
    for (const [id, pending] of pendingSnapshotTabs) {
      if (pending.windowId === msg.windowId && !liveIds.has(id)) pendingSnapshotTabs.delete(id);
    }
    const openUrls = new Set(openTabs.map((tab) =>
      snapshotUrl(tab.pendingUrl) || snapshotUrl(tab.url) || pendingSnapshotTabs.get(tab.id)?.url || ""));
    const pendingGroups = new Map();
    const failures = [];
    let restored = 0;
    let skipped = 0;
    for (const saved of snapshot.tabs) {
      if (openUrls.has(saved.url)) {
        skipped += 1;
        continue;
      }
      try {
        const created = await browser.tabs.create({ windowId: msg.windowId, url: saved.url, pinned: saved.pinned, active: false });
        pendingSnapshotTabs.set(created.id, { windowId: msg.windowId, url: saved.url });
        openUrls.add(saved.url);
        restored += 1;
        // Browsers do not permit pinned tabs inside groups.
        if (!saved.pinned) {
          const key = saved.groupTitle ? `title:${saved.groupTitle}` : `untitled:${saved.groupKey}`;
          if (!pendingGroups.has(key)) pendingGroups.set(key, { title: saved.groupTitle, color: saved.color, tabIds: [] });
          pendingGroups.get(key).tabIds.push(created.id);
        }
      } catch (error) {
        failures.push({ url: saved.url, error: error.message || "tab_create_failed" });
      }
    }
    for (const group of pendingGroups.values()) {
      try {
        const created = await createOrMergeTabGroup({ ...group, windowId: msg.windowId, existingByTitle });
        if (group.title) existingByTitle.set(group.title, created);
      } catch (error) {
        failures.push({ groupTitle: group.title, error: error.message || "group_restore_failed" });
      }
    }
    return { ok: failures.length === 0, restored, skipped, ...(failures.length ? { error: "restore_partial", failures } : {}) };
  });
}

function normalizeTimedSession(value) {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.lensId !== "string" ||
      !Number.isFinite(value.endsAt) || !Number.isFinite(value.startedAt) || !isPersistedView(value.previousView)) return null;
  return value;
}

async function handleTimedStart(msg) {
  if (!Number.isInteger(msg.minutes) || msg.minutes < 1 || msg.minutes > 240) return { ok: false, error: "invalid_minutes" };
  if (!(await getLenses()).some((lens) => lens.id === msg.lensId)) return { ok: false, error: "missing_lens" };
  const stored = await browser.storage.local.get(TIMED_SESSION_KEY);
  const previousSession = normalizeTimedSession(stored[TIMED_SESSION_KEY]);
  const startedAt = Date.now();
  const session = {
    id: `timed_${startedAt}_${Math.random().toString(36).slice(2)}`,
    lensId: msg.lensId,
    startedAt,
    endsAt: startedAt + msg.minutes * 60000,
    previousView: previousSession ? previousSession.previousView : await getActiveView(),
  };
  await browser.alarms.create(TIMED_SESSION_ALARM, { when: session.endsAt });
  try {
    const ok = await activateView({ kind: "lens", lensId: msg.lensId },
      { trigger: "timed", triggerId: session.id, timedSession: session });
    if (!ok) {
      await restoreTimedAlarm();
      return { ok: false, error: "activation_failed" };
    }
  } catch (error) {
    await restoreTimedAlarm();
    throw error;
  }
  return { ok: true, session: { lensId: session.lensId, endsAt: session.endsAt } };
}

async function handleTimedCancel() {
  const stored = await browser.storage.local.get([TIMED_SESSION_KEY, "activeView", "lastActivation",
    FOCUS_SESSION_HISTORY_KEY, "expandedGroups", "collapsedGroups"]);
  if (normalizeTimedSession(stored[TIMED_SESSION_KEY])) {
    const view = await getActiveView();
    await setActiveView(view, { trigger: "manual" });
    await recordActivationSession(view, { trigger: "manual" }, stored);
  } else {
    await browser.alarms.clear(TIMED_SESSION_ALARM);
  }
  return { ok: true };
}

async function restoreTimedAlarm() {
  const stored = await browser.storage.local.get([TIMED_SESSION_KEY, "activeView", "lastActivation", "lenses"]);
  const session = normalizeTimedSession(stored[TIMED_SESSION_KEY]);
  if (!session) {
    await browser.alarms.clear(TIMED_SESSION_ALARM);
    return;
  }
  if (viewKey(stored.activeView) !== `lens:${session.lensId}` ||
      stored.lastActivation?.trigger !== "timed" || stored.lastActivation?.triggerId !== session.id) {
    await browser.storage.local.set({ [TIMED_SESSION_KEY]: null });
    await browser.alarms.clear(TIMED_SESSION_ALARM);
    return;
  }
  if (session.endsAt > Date.now()) {
    await browser.alarms.create(TIMED_SESSION_ALARM, { when: session.endsAt });
    return;
  }
  const previous = resolvableView(session.previousView, stored.lenses);
  const target = previous.kind === "all" && session.previousView.kind === "lens" ? await getAutomationFallback() : previous;
  if (!(await activateView(target, { trigger: "manual" }))) throw new Error("Timed lens reversion failed.");
}

async function handleLensState(windowId) {
  await sessionStateReady;
  const [lenses, persistedActiveView, stored, aiEnabled] = await Promise.all([
    getLenses(),
    getActiveView(),
    browser.storage.local.get(["lastActivation", TIMED_SESSION_KEY, LENS_SNAPSHOTS_KEY]),
    aiGroupingEnabled(),
  ]);
  const activeView = typeof windowId === "number" && transientViewsByWindow.has(windowId)
    ? transientViewsByWindow.get(windowId)
    : persistedActiveView;
  const query = typeof windowId === "number" ? { windowId } : {};
  const groups = await browser.tabGroups.query(query);
  const tabs = await browser.tabs.query(query);
  const hostsByGroup = new Map();
  for (const tab of tabs) {
    const host = webUrlHost(tab.url);
    if (!host) continue;
    if (!hostsByGroup.has(tab.groupId)) hostsByGroup.set(tab.groupId, new Set());
    hostsByGroup.get(tab.groupId).add(host);
  }
  const snapshots = normalizedSnapshots(stored[LENS_SNAPSHOTS_KEY]);
  const timedSession = normalizeTimedSession(stored[TIMED_SESSION_KEY]);
  const savedIn = await lensesMatchingGroups(lenses, groups, tabs);
  const hasAppleBinding = lenses.some((lens) => lens.triggers.appleFocusIds.length > 0) ||
    Boolean(socket && socket.readyState === WebSocket.OPEN);
  return {
    activeView,
    windowProfile: getWindowProfile(windowId),
    lastActivation: isRecord(stored.lastActivation) ? stored.lastActivation : null,
    timedSession: timedSession ? { lensId: timedSession.lensId, endsAt: timedSession.endsAt } : null,
    lenses: lenses.map((lens) => ({
      id: lens.id,
      name: lens.name,
      icon: lens.icon,
      color: lens.color,
      active: activeView.kind === "lens" && activeView.lensId === lens.id,
      snapshot: snapshots[lens.id] ? { at: snapshots[lens.id].at, tabCount: snapshots[lens.id].tabs.length } : null,
    })),
    currentGroups: groups.map((group, index) => ({
      title: typeof group.title === "string" ? group.title : "",
      color: typeof group.color === "string" ? group.color : null,
      savedIn: savedIn[index] || [],
      urlHosts: [...(hostsByGroup.get(group.id) || [])],
    })),
    hasGroups: groups.length > 0,
    hasAppleBinding,
    aiEnabled,
    busPairingStatus: pairingStatus,
  };
}

async function handleLensActivate(windowId, view) {
  const ok = await activateView(view, { trigger: "manual", windowId });
  return ok === false ? { ok: false } : { ok: true };
}

async function handleLensSave(msg) {
  const source = msg && msg.source;
  const name = typeof msg.name === "string" && msg.name.trim() ? msg.name.trim() : "";
  if (name === "") {
    return { ok: false, error: "missing_name" };
  }
  let titles = [];
  if (source === "window") {
    // A window save without a concrete window would silently sweep in groups from
    // every other window; refuse instead of guessing.
    if (typeof msg.windowId !== "number") {
      return { ok: false, error: "missing_window" };
    }
    titles = (await browser.tabGroups.query({ windowId: msg.windowId })).map((group) => group.title);
  } else if (source === "group" && typeof msg.groupTitle === "string") {
    titles = [msg.groupTitle];
  }
  const now = Date.now();
  const lens = {
    id: generateLensId(),
    name,
    icon: typeof msg.icon === "string" && msg.icon ? msg.icon : "target",
    color: typeof msg.color === "string" ? msg.color : null,
    groupSelectors: selectorsFromTitles(titles),
    triggers: { appleFocusIds: [], calendarPatterns: [] },
    createdAt: now,
    updatedAt: now,
  };
  const lenses = await getLenses();
  lenses.push(lens);
  await saveLenses(lenses);
  return { ok: true, lens };
}

async function handleLensUpdate(msg) {
  if (!msg || typeof msg.lensId !== "string" || !isRecord(msg.patch)) {
    return { ok: false, error: "invalid_lens" };
  }
  const lenses = await getLenses();
  const index = lenses.findIndex((lens) => lens.id === msg.lensId);
  if (index === -1) {
    return { ok: false, error: "missing_lens" };
  }
  const patch = msg.patch;
  if (hasOwn(patch, "groupSelectors") && !validSelectors(patch.groupSelectors)) {
    return { ok: false, error: "invalid_selectors" };
  }
  const updated = { ...lenses[index] };
  if (typeof patch.name === "string" && patch.name.trim()) updated.name = patch.name.trim();
  if (typeof patch.icon === "string" && patch.icon) updated.icon = patch.icon;
  if (hasOwn(patch, "color")) updated.color = typeof patch.color === "string" ? patch.color : null;
  if (hasOwn(patch, "groupSelectors")) updated.groupSelectors = normalizedSelectors(patch.groupSelectors);
  if (isRecord(patch.triggers)) {
    updated.triggers = {
      appleFocusIds: hasOwn(patch.triggers, "appleFocusIds")
        ? normalizedTriggerStrings(patch.triggers.appleFocusIds)
        : updated.triggers.appleFocusIds,
      calendarPatterns: hasOwn(patch.triggers, "calendarPatterns")
        ? normalizedTriggerStrings(patch.triggers.calendarPatterns)
        : updated.triggers.calendarPatterns,
    };
  }
  updated.updatedAt = Date.now();
  lenses[index] = updated;
  await saveLenses(lenses);
  return { ok: true };
}

async function handleLensDelete(msg) {
  const lensId = msg && typeof msg.lensId === "string" ? msg.lensId : null;
  if (lensId === null) {
    return { ok: false, error: "invalid_lens" };
  }
  const lenses = await getLenses();
  await saveLenses(lenses.filter((lens) => lens.id !== lensId));
  const storedSnapshots = await browser.storage.local.get(LENS_SNAPSHOTS_KEY);
  const snapshots = normalizedSnapshots(storedSnapshots[LENS_SNAPSHOTS_KEY]);
  delete snapshots[lensId];
  await browser.storage.local.set({ [LENS_SNAPSHOTS_KEY]: snapshots });
  // Schedules are keyed by lensId; leaving one behind keeps the minute alarm
  // alive for a lens that can never be activated or edited again.
  const storedSchedules = await browser.storage.local.get("lensSchedules");
  const schedules = normalizeLensSchedules(storedSchedules.lensSchedules);
  const remainingSchedules = schedules.filter((schedule) => schedule.lensId !== lensId);
  if (remainingSchedules.length !== schedules.length) {
    await browser.storage.local.set({ lensSchedules: remainingSchedules });
    await syncScheduleAlarm().catch((error) => console.error("Schedule alarm sync error:", error));
  }
  let removedWindowOverride = false;
  for (const [windowId, profile] of windowProfileOverrides) {
    if (profile.kind === "lens" && profile.lensId === lensId) {
      windowProfileOverrides.delete(windowId);
      removedWindowOverride = true;
    }
  }
  if (removedWindowOverride) {
    await persistSessionWindowState();
  }
  const { activeView } = await browser.storage.local.get("activeView");
  if (isRecord(activeView) && activeView.kind === "lens" && activeView.lensId === lensId) {
    await activateView({ kind: "all" }, { trigger: "manual" });
  }
  return { ok: true };
}

async function handleLensLinkFocus(msg) {
  const focusId = msg && typeof msg.focusId === "string" && msg.focusId !== "" ? msg.focusId : null;
  if (focusId === null) {
    return { ok: false, error: "invalid_focus" };
  }
  const lensId = msg && typeof msg.lensId === "string" && msg.lensId !== "" ? msg.lensId : null;
  const lenses = await getLenses();
  let changed = false;
  // Exclusivity: a Focus mode links to exactly one lens. Strip it everywhere first.
  for (const lens of lenses) {
    const ids = Array.isArray(lens.triggers?.appleFocusIds) ? lens.triggers.appleFocusIds : [];
    if (ids.includes(focusId)) {
      lens.triggers = { ...lens.triggers, appleFocusIds: ids.filter((id) => id !== focusId) };
      lens.updatedAt = Date.now();
      changed = true;
    }
  }
  if (lensId !== null) {
    const target = lenses.find((lens) => lens.id === lensId);
    if (!target) {
      return { ok: false, error: "missing_lens" };
    }
    const ids = Array.isArray(target.triggers?.appleFocusIds) ? target.triggers.appleFocusIds : [];
    target.triggers = { ...target.triggers, appleFocusIds: [...new Set([...ids, focusId])] };
    target.updatedAt = Date.now();
    changed = true;
  }
  if (changed) {
    await saveLenses(lenses);
  }
  // The binding above is the transaction. Clearing the stale unmapped marker and
  // its notification is post-commit cleanup: a failure there must not tell the
  // caller the binding failed, or it will retry an edit that already landed.
  let cleanupFailed = false;
  try {
    const stored = await browser.storage.local.get("unmappedFocusId");
    if (stored.unmappedFocusId === focusId) {
      await browser.notifications.clear(UNBOUND_APPLE_FOCUS_NOTIFICATION_ID);
      await browser.storage.local.set({ unmappedFocusId: null });
    }
  } catch (error) {
    cleanupFailed = true;
    console.error("Focus binding cleanup failed:", error);
  }
  return cleanupFailed ? { ok: true, cleanupFailed: true } : { ok: true };
}

async function handleLensReorder(msg) {
  const orderedIds = msg && Array.isArray(msg.orderedIds)
    ? msg.orderedIds.filter((id) => typeof id === "string")
    : null;
  if (orderedIds === null) {
    return { ok: false, error: "invalid_order" };
  }
  const lenses = await getLenses();
  const byId = new Map(lenses.map((lens) => [lens.id, lens]));
  const reordered = [];
  for (const id of orderedIds) {
    const lens = byId.get(id);
    if (lens) {
      reordered.push(lens);
      byId.delete(id);
    }
  }
  for (const lens of lenses) {
    if (byId.has(lens.id)) {
      reordered.push(lens);
    }
  }
  await saveLenses(reordered);
  return { ok: true };
}

async function handleLensImport(msg) {
  const code = msg && typeof msg.code === "string" ? msg.code : "";
  let parsed;
  try {
    parsed = JSON.parse(code.trim());
  } catch (error) {
    return { ok: false, error: "invalid_code" };
  }
  if (!isRecord(parsed)) return { ok: false, error: "invalid_code" };
  const portable = parsed.tabloupeLensPack === 1 && Array.isArray(parsed.lenses)
    ? parsed.lenses
    : parsed.tabloupeLens === 1 && isRecord(parsed.lens) ? [parsed.lens] : [];
  if (portable.length === 0 || portable.length > 100 ||
      portable.some((lens) => !isRecord(lens) || typeof lens.name !== "string" || !lens.name.trim())) {
    return { ok: false, error: "invalid_code" };
  }
  if (portable.some((lens) => !validSelectors(lens.groupSelectors))) {
    return { ok: false, error: "invalid_selectors" };
  }
  const now = Date.now();
  const lenses = await getLenses();
  const usedIds = new Set(lenses.map((lens) => lens.id));
  const imported = portable.map((lens) => {
    const baseId = generateLensId();
    let id = baseId;
    let suffix = 0;
    while (usedIds.has(id)) id = `${baseId}_${++suffix}`;
    usedIds.add(id);
    return normalizeLens({
      icon: lens.icon,
      color: lens.color,
      groupSelectors: lens.groupSelectors,
      id,
      name: lens.name.trim(),
      triggers: { appleFocusIds: [], calendarPatterns: [] },
      createdAt: now,
      updatedAt: now,
    });
  });
  await saveLenses([...lenses, ...imported]);
  return { ok: true, lens: imported[0], lenses: imported };
}

function start() {
  setConnectionState("reconnecting").catch((error) => {
    console.error("Connection state error:", error);
  });
  browser.storage.local.get("lastError")
    .then((stored) => {
      lastError = normalizeLastError(stored.lastError);
      return refreshBadge();
    })
    .catch((error) => {
      console.error("Last error init error:", error);
    });
  browser.storage.local.get(AI_AUTO_GROUP_KEY)
    .then((stored) => { autoGroupEnabled = stored[AI_AUTO_GROUP_KEY] === true; })
    .catch((error) => console.error("Auto-group init error:", error));
  const lensSyncInit = browser.storage.local.get(SYNC_LENSES_KEY)
    .then((stored) => { lensSyncEnabled = stored[SYNC_LENSES_KEY] === true; })
    .catch((error) => console.error("Lens sync init error:", error));
  syncScheduleAlarm().catch((error) => console.error("Schedule alarm init error:", error));
  migrateToLensesV2()
    .then(() => {
      lensMigrationError = null;
    })
    .catch((error) => {
      // Record the failure as well as logging it: the legacy key and the old
      // schemaVersion are still in storage, so lens mutations must stay closed
      // (see ensureLensMigration) until a retry lands.
      lensMigrationError = error;
      console.error("Lens migration error:", error);
    })
    .finally(() => {
      // Unblock all lens reads/writes now that migration has settled; must run
      // before reconcileLensSync (which reads lenses through getLenses).
      resolveLensMigrationReady();
      enqueueFocusWork(() => restoreTimedAlarm()).catch((error) => console.error("Timed alarm init error:", error));
      reconcilePendingGroupMetadata().catch((error) => console.error("Pending group metadata init error:", error));
      reconcilePendingViewActivation().catch((error) => console.error("Pending view reconcile init error:", error));
      connect();
      lensSyncInit
        .then(() => {
          // A failed migration leaves `lenses` without the legacy-derived
          // lenses; a full reconcile from that inventory could remove synced
          // lenses on other devices.
          if (lensSyncEnabled && lensMigrationError === null) {
            return reconcileLensSync();
          }
          return undefined;
        })
        .catch((error) => console.error("Lens sync reconcile failed:", error));
    });
}

// Initialization is handled by invoking start() at script evaluation. In MV2
// event-page mode the script is re-evaluated on wake, so startup work must stay
// idempotent and durable state must live in storage.local.

browser.runtime.onMessage.addListener((message) => {
  if (message && message.type === "lens-state") {
    return handleLensState(message.windowId);
  }
  if (message && message.type === "lens-activate") {
    return enqueueFocusWork(() => handleLensActivate(message.windowId, message.view));
  }
  if (message && message.type === "lens-save") {
    return enqueueFocusWork(() => handleLensSave(message));
  }
  if (message && message.type === "lens-update") {
    return enqueueFocusWork(() => handleLensUpdate(message));
  }
  if (message && message.type === "lens-delete") {
    return enqueueFocusWork(() => handleLensDelete(message));
  }
  if (message && message.type === "lens-link-focus") {
    return enqueueFocusWork(() => handleLensLinkFocus(message));
  }
  if (message && message.type === "lens-reorder") {
    return enqueueFocusWork(() => handleLensReorder(message));
  }
  if (message && message.type === "lens-import") {
    return enqueueFocusWork(() => handleLensImport(message));
  }
  if (message && message.type === "lens-snapshot-save") {
    return enqueueFocusWork(() => handleLensSnapshotSave(message));
  }
  if (message && message.type === "lens-snapshot-restore") {
    return enqueueFocusWork(() => handleLensSnapshotRestore(message));
  }
  if (message && message.type === "lens-timed-start") {
    return enqueueFocusWork(() => handleTimedStart(message));
  }
  if (message && message.type === "lens-timed-cancel") {
    return enqueueFocusWork(() => handleTimedCancel());
  }
  if (message && message.type === "window-profile-set") {
    return enqueueFocusWork(() => handleWindowProfileSet(message));
  }
  if (message && message.type === "ai-group-state") {
    return handleGroupState(message.windowId);
  }
  if (message && message.type === "ai-group-preview") {
    return handleGroupPreview(message.windowId);
  }
  if (message && message.type === "ai-group-apply") {
    return enqueueFocusWork(() => handleGroupApply(message.windowId, message.groups));
  }
  if (message && message.type === "ai-group-clear") {
    return Promise.resolve(handleGroupClear(message.windowId));
  }
  if (message && message.type === "open-tab-search") {
    return openTabSearchOverlay().catch((error) => {
      console.error("Tab search error:", error);
      return { ok: false, error: "open_failed" };
    });
  }
  if (message && message.type === "tabsearch-list") {
    return listTabsForSearch();
  }
  if (message && message.type === "tabsearch-containers") {
    return containersForSearch();
  }
  if (message && message.type === "tabsearch-activate") {
    return activateTabFromSearch(message.tabId, message.windowId);
  }
  if (message && message.type === "tabsearch-close") {
    return closeTabFromSearch(message.tabId);
  }
  if (message && message.type === "tabsearch-close-many") {
    return closeManyTabsFromSearch(message.tabIds);
  }
  if (message && message.type === "tabsearch-recently-closed") {
    return recentlyClosedFromSearch();
  }
  if (message && message.type === "tabsearch-enable-recently-closed") {
    return enableRecentlyClosedFromSearch();
  }
  if (message && message.type === "tabsearch-restore-session") {
    return restoreSessionFromSearch(message.sessionId);
  }
  if (message && message.type === "tabsearch-group") {
    return groupTabsFromSearch(message.tabIds, message.title, message.windowId, message.groupId);
  }
  if (message && message.type === "tabsearch-ungroup") {
    return ungroupTabsFromSearch(message.tabIds);
  }
  if (message && message.type === "tabsearch-move-new-window") {
    return moveTabsToNewWindow(message.tabIds);
  }
  if (message && message.type === "tabsearch-set-pinned") {
    return setTabsPinnedFromSearch(message.tabIds, message.pinned);
  }
  if (message && message.type === "tabsearch-discard") {
    return discardTabsFromSearch(message.tabIds);
  }
  if (message && message.type === "tabsearch-move") {
    return moveTabsFromSearch(message.tabIds, message.windowId, message.anchorId, message.placeAfter, message.groupId);
  }
  if (message && message.type === "tabsearch-move-container") {
    return moveTabsToContainerFromSearch(message.tabIds, message.cookieStoreId);
  }
  if (message && message.type === "tabsearch-ai-preview") {
    return tabsearchAiPreview(message.windowId, message.tabIds);
  }
  if (message && message.type === "tabsearch-history") {
    return searchHistoryFromSearch(message.query);
  }
  if (message && message.type === "tabsearch-web-search") {
    return webSearchFromSearch(message.query);
  }
  if (message && message.type === "tabsearch-shortcut-set") {
    return enqueueSearchTabsShortcut(() => setTabSearchShortcut(message.shortcut));
  }
  if (message && message.type === "tabsearch-open-url") {
    return openUrlFromSearch(message.url);
  }
  return false;
});

if (browser.windows && browser.windows.onRemoved) {
  browser.windows.onRemoved.addListener((windowId) => {
    lastProposalByWindow.delete(windowId);
    proposalGenByWindow.delete(windowId);
    const removedTransient = transientViewsByWindow.delete(windowId);
    const removedProfile = windowProfileOverrides.delete(windowId);
    if (removedTransient || removedProfile) {
      persistSessionWindowState();
    }
    const timer = autoGroupDebounceTimers.get(windowId);
    if (timer) { clearTimeout(timer); autoGroupDebounceTimers.delete(windowId); }
    clearTimeout(autoGroupCooldownTimers.get(windowId));
    autoGroupCooldownTimers.delete(windowId);
    autoGroupCooldown.delete(windowId);
    autoGroupInflight.delete(windowId);
  });
}

if (browser.tabs && browser.tabs.onCreated && browser.tabs.onCreated.addListener) {
  browser.tabs.onCreated.addListener((tab) => {
    if (tab && typeof tab.windowId === "number") {
      scheduleAutoGroup(tab.windowId);
    }
  });
}
if (browser.tabs && browser.tabs.onUpdated && browser.tabs.onUpdated.addListener) {
  browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo && changeInfo.status === "complete" && tab && typeof tab.windowId === "number") {
      pendingSnapshotTabs.delete(tabId);
      scheduleAutoGroup(tab.windowId);
    }
  });
}
if (browser.contextualIdentities) {
  for (const eventName of ["onCreated", "onRemoved", "onUpdated"]) {
    const event = browser.contextualIdentities[eventName];
    if (event && typeof event.addListener === "function") {
      event.addListener(invalidateContainersCache);
    }
  }
}


function openOptionsFromNotification(notificationId) {
  if (!notificationId.startsWith(OPTIONS_NOTIFICATION_PREFIX)) {
    return;
  }
  bestEffort(browser.runtime.openOptionsPage(), "Opening options from notification failed:");
  bestEffort(browser.notifications.clear(notificationId), "Notification clear failed:");
}

browser.notifications.onClicked.addListener(openOptionsFromNotification);

if (browser.notifications.onButtonClicked) {
  browser.notifications.onButtonClicked.addListener(openOptionsFromNotification);
}

browser.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "sync") {
    if (lensSyncEnabled) {
      pullLensSync().catch((error) => console.error("Lens sync pull failed:", error));
    }
    return;
  }
  if (areaName !== "local") {
    return;
  }

  if (changes.lastError) {
    lastError = normalizeLastError(changes.lastError.newValue);
    refreshBadge().catch((error) => {
      console.error("Badge error:", error);
    });
  }

  if (changes.aiAutoGroup) {
    autoGroupEnabled = changes.aiAutoGroup.newValue === true;
    if (autoGroupEnabled) {
      browser.tabs.query({})
        .then((tabs) => {
          const windowIds = new Set(tabs.map((tab) => tab.windowId).filter((id) => typeof id === "number"));
          for (const id of windowIds) { scheduleAutoGroup(id); }
        })
        .catch((error) => console.error("Auto-group enable error:", error));
    }
  }

  if (changes.tabSearchShortcut && browser.commands) {
    const shortcut = normalizeTabSearchShortcut(changes.tabSearchShortcut.newValue);
    enqueueSearchTabsShortcut(() => syncSearchTabsCommand(shortcut))
      .catch((error) => console.error("search-tabs command sync failed:", error));
  }

  if (changes.lensSchedules) {
    syncScheduleAlarm().catch((error) => console.error("Schedule alarm sync error:", error));
  }

  if (changes[BUS_TOKEN_KEY]) {
    if (socket && socket.readyState !== WebSocket.CLOSED) {
      socket.close();
    } else {
      connect();
    }
  }

  const hasLensSyncChange = changes.lenses ||
    changes.lensSchedules ||
    changes[AI_GROUPING_PROMPT_KEY] ||
    changes.tabSearchShortcut;
  if (changes[SYNC_LENSES_KEY]) {
    lensSyncEnabled = changes[SYNC_LENSES_KEY].newValue === true;
    if (lensSyncEnabled) {
      reconcileLensSync().catch((error) => console.error("Lens sync reconcile failed:", error));
    } else {
      cancelLensSyncPush();
    }
  }
  if (hasLensSyncChange && !applyingInboundLensSync && !consumeInboundSyncEcho(changes)) {
    queueLensSyncPushFromLocalChange(changes);
    recordLocalLensSyncTimestamps(changes)
      .catch((error) => console.error("Lens sync timestamp failed:", error))
      .finally(() => scheduleLensSyncPush());
  }
});

// ── Tab group logic ────────────────────────────────────────

function normalizeLastError(value) {
  return isRecord(value) && typeof value.message === "string" ? value : null;
}

async function refreshBadge() {
  try {
    if (!browser.browserAction) {
      return;
    }
    if (lastError) {
      await browser.browserAction.setBadgeText({ text: "!" });
      await browser.browserAction.setBadgeBackgroundColor({ color: "#B71C1C" });
      await browser.browserAction.setTitle({ title: `Tabloupe — ${lastError.message}` });
      return;
    }
    const badge = focusBadge || {};
    const text = typeof badge.text === "string" ? badge.text : "";
    await browser.browserAction.setBadgeText({ text });
    if (badge.color) {
      await browser.browserAction.setBadgeBackgroundColor({ color: badge.color });
    }
    await browser.browserAction.setTitle({ title: badge.title || "Tabloupe" });
  } catch (error) {
    console.error("Badge error:", error);
  }
}

async function setFocusBadge(badge) {
  focusBadge = {
    text: typeof badge.text === "string" ? badge.text : "",
    color: badge.color || null,
    title: badge.title || "Tabloupe",
  };
  await refreshBadge();
}

function setConnectionState(state) {
  const update = connectionStateUpdateQueue.catch(() => {}).then(async () => {
    await browser.storage.local.set({ connectionState: state });
    await refreshBadge();
  });
  connectionStateUpdateQueue = update;
  return update;
}

async function setLastError(code, message) {
  lastError = {
    code: typeof code === "string" ? code : "ai_failed",
    message: typeof message === "string" ? message : "AI operation failed.",
    at: Date.now(),
    source: "ai",
  };
  await browser.storage.local.set({ lastError });
  await refreshBadge();
}

// Purely diagnostic: clearing the stored error must never be the reason an
// otherwise successful action (an AI preview that already has its result) is
// reported as failed.
async function clearLastError() {
  lastError = null;
  try {
    await browser.storage.local.set({ lastError: null });
  } catch (error) {
    console.error("Clearing lastError failed:", error);
  }
  await refreshBadge();
}

async function notify(options, notificationId) {
  try {
    if (notificationId) {
      await browser.notifications.create(notificationId, options);
    } else {
      await browser.notifications.create(options);
    }
  } catch (error) {
    console.error("Notification error:", error);
  }
}

const CLEAR_ACTION_DIAGNOSTICS = Object.freeze({
  unmappedFocusId: null,
  missingGroup: null,
  emptyGroup: null,
  expandedGroups: [],
  collapsedGroups: [],
  updateFailures: [],
  windowFailures: [],
});

async function persistActionDiagnostics(values) {
  try {
    await browser.storage.local.set(values);
  } catch (error) {
    console.error("Activation diagnostics error:", error);
  }
}

function groupLabel(group) {
  const title = typeof group.title === "string" && group.title.length > 0 ? group.title : `#${group.id}`;
  return typeof group.windowId === "number" ? `${title} (window ${group.windowId})` : title;
}

function truncateList(items, separator = ", ") {
  if (items.length <= NOTIFICATION_LIST_MAX) {
    return items.join(separator);
  }
  const hidden = items.length - NOTIFICATION_LIST_MAX;
  return `${items.slice(0, NOTIFICATION_LIST_MAX).join(separator)}${separator}… (+${hidden} more)`;
}

async function setGroupCollapsed(group, collapsed) {
  if (group.collapsed === collapsed) {
    return null;
  }

  try {
    await browser.tabGroups.update(group.id, { collapsed });
    group.collapsed = collapsed;
    return null;
  } catch (error) {
    console.error("Tab group update error:", group.id, group.title, error);
    return groupLabel(group);
  }
}

async function setGroupsCollapsed(groups, collapsed) {
  const failures = await Promise.all(groups.map((group) => setGroupCollapsed(group, collapsed)));
  return failures.filter((failure) => failure !== null);
}

async function activateMatchingGroups(matching, others = []) {
  let activated = false;
  const failures = [];
  const keepExpanded = new Set();

  // One tabs.query instead of N+1: bucket every tab by group, track each
  // window's active tab and first ungrouped tab, so a focus mapped to many
  // groups doesn't fan out a query per group plus a per-group active-tab lookup.
  const allTabs = await browser.tabs.query({});
  const tabsByGroup = new Map();
  const ungroupedByWindow = new Map();
  const activeByWindow = new Map();
  let firstActiveTab = null;
  for (const tab of allTabs) {
    if (typeof tab.groupId === "number" && tab.groupId !== -1) {
      const bucket = tabsByGroup.get(tab.groupId);
      if (bucket) {
        bucket.push(tab);
      } else {
        tabsByGroup.set(tab.groupId, [tab]);
      }
    } else if (isUngroupedTab(tab) && typeof tab.windowId === "number" && !ungroupedByWindow.has(tab.windowId)) {
      ungroupedByWindow.set(tab.windowId, tab);
    }
    if (tab.active) {
      if (firstActiveTab === null) {
        firstActiveTab = tab;
      }
      if (typeof tab.windowId === "number" && !activeByWindow.has(tab.windowId)) {
        activeByWindow.set(tab.windowId, tab);
      }
    }
  }

  const matchingGroupIds = new Set(matching.map((group) => group.id));
  const othersGroupIds = new Set(others.map((group) => group.id));

  // Handoff into a matching group: at most one per window, and only when the
  // window's active tab must move. An active tab that is ungrouped or already
  // inside a matching (soon-to-be-expanded) group is safe, so re-activating a
  // tab there is unnecessary and would yank focus into a different group.
  const handledWindows = new Set();
  for (const group of matching) {
    const tabs = tabsByGroup.get(group.id) || [];
    if (tabs.length === 0) {
      continue;
    }
    activated = true;
    const windowKey = typeof group.windowId === "number" ? group.windowId : "__nowin__";
    if (handledWindows.has(windowKey)) {
      continue;
    }
    const activeTab = typeof group.windowId === "number"
      ? activeByWindow.get(group.windowId) || null
      : firstActiveTab;
    if (!activeTab || isUngroupedTab(activeTab) ||
        (typeof activeTab.groupId === "number" && matchingGroupIds.has(activeTab.groupId))) {
      handledWindows.add(windowKey);
      continue;
    }
    const target = tabs.find((tab) => tab.active) || tabs[0];
    try {
      await browser.tabs.update(target.id, { active: true });
      handledWindows.add(windowKey);
    } catch (error) {
      console.error("Tab activation error:", group.id, group.title, error);
      failures.push(groupLabel(group));
    }
  }

  // Collapse safety for windows with no matching group: Firefox refuses to
  // collapse a group that holds the active tab. Move focus to an ungrouped tab
  // where one exists; otherwise leave that window's active group expanded
  // (reported via keepExpanded) rather than surfacing a preventable failure.
  for (const [windowId, activeTab] of activeByWindow) {
    if (handledWindows.has(windowId)) {
      continue;
    }
    if (!activeTab || typeof activeTab.groupId !== "number" || !othersGroupIds.has(activeTab.groupId)) {
      continue;
    }
    const ungrouped = ungroupedByWindow.get(windowId);
    if (ungrouped) {
      try {
        await browser.tabs.update(ungrouped.id, { active: true });
      } catch (error) {
        console.error("Ungrouped handoff error:", windowId, error);
        keepExpanded.add(activeTab.groupId);
      }
    } else {
      keepExpanded.add(activeTab.groupId);
    }
  }

  return { activated, failures, keepExpanded };
}

async function resolveActivation(view, windowId) {
  if (isRecord(view) && view.kind === "all") {
    return { ok: true, view: { kind: "all" }, name: "All groups", selectors: null, badgeText: "", badgeColor: null };
  }
  if (isRecord(view) && view.kind === "lens" && typeof view.lensId === "string") {
    const lens = (await getLenses()).find((candidate) => candidate.id === view.lensId);
    if (!lens) {
      return { ok: false, error: "missing_lens" };
    }
    return {
      ok: true,
      view: { kind: "lens", lensId: lens.id },
      name: lens.name,
      selectors: lens.groupSelectors,
      badgeText: lens.name.substring(0, 1).toUpperCase(),
      badgeColor: lens.color || "#00C853",
    };
  }
  if (isRecord(view) && view.kind === "transient") {
    if (!validSelectors(view.selectors)) return { ok: false, error: "invalid_selectors" };
    return {
      ok: true,
      view: {
        kind: "transient",
        label: typeof view.label === "string" && view.label ? view.label : "Temporary view",
        selectors: normalizedSelectors(view.selectors),
        windowId,
      },
      name: typeof view.label === "string" && view.label ? view.label : "Temporary view",
      selectors: normalizedSelectors(view.selectors),
      badgeText: "",
      badgeColor: null,
    };
  }
  return { ok: false, error: "invalid_view" };
}

async function rememberActivatedView(resolvedView, activation) {
  if (resolvedView.kind === "transient") {
    if (typeof resolvedView.windowId === "number") {
      transientViewsByWindow.set(resolvedView.windowId, resolvedView);
      await persistSessionWindowState();
    }
    return;
  }
  // A persisted view is applied across every window, so transient views are
  // genuinely overridden everywhere — drop them all.
  if (transientViewsByWindow.size > 0) {
    transientViewsByWindow.clear();
    await persistSessionWindowState();
  }
  await setActiveView(resolvedView, activation);
  publishLensStateSoon();
}

async function discardCollapsedGroupTabs(groups) {
  if (!browser.tabs || typeof browser.tabs.discard !== "function" || groups.length === 0) {
    return;
  }
  if (!(await discardCollapsedTabsEnabled())) {
    return;
  }

  const groupIdsByWindow = new Map();
  for (const group of groups) {
    if (typeof group.id !== "number" || typeof group.windowId !== "number") {
      continue;
    }
    const groupIds = groupIdsByWindow.get(group.windowId);
    if (groupIds) {
      groupIds.add(group.id);
    } else {
      groupIdsByWindow.set(group.windowId, new Set([group.id]));
    }
  }

  await Promise.all(Array.from(groupIdsByWindow, async ([windowId, groupIds]) => {
    // A newer activation may have re-expanded one of these groups between the
    // collapse and this deferred discard. Re-query group state and never unload
    // tabs from a group that is visible again.
    let liveGroups;
    try {
      liveGroups = await browser.tabGroups.query({ windowId });
    } catch (error) {
      return;
    }
    const stillCollapsed = new Set(
      liveGroups
        .filter((group) => group.collapsed === true && groupIds.has(group.id))
        .map((group) => group.id),
    );
    if (stillCollapsed.size === 0) {
      return;
    }
    let tabs;
    try {
      tabs = await browser.tabs.query({ windowId });
    } catch (error) {
      return;
    }
    const ids = tabs
      .filter((tab) => (
        stillCollapsed.has(tab.groupId) &&
        !tab.active &&
        !tab.pinned &&
        !tab.audible &&
        !tab.discarded &&
        GROUPABLE_URL.test(tab.url || "") &&
        typeof tab.id === "number"
      ))
      .map((tab) => tab.id);
    if (ids.length > 0) {
      browser.tabs.discard(ids).catch(() => {});
    }
  }));
}

async function applyResolvedToGroupsUnlocked(resolved, allGroups, activation, { persist = true } = {}) {
  if (resolved.view.kind === "all") {
    const updateFailures = await setGroupsCollapsed(allGroups, false);
    if (persist) {
      await rememberActivatedView(resolved.view, activation);
    }
    await persistActionDiagnostics({
      ...CLEAR_ACTION_DIAGNOSTICS,
      lastAction: updateFailures.length === 0 ? "expanded_all" : "expanded_all_with_errors",
      updateFailures,
    });
    if (persist) {
      await setFocusBadge({ text: "", color: null, title: "Tabloupe" });
    }
    return { ok: true, expandedGroups: allGroups.map((group) => group.title), collapsedGroups: [], updateFailures };
  }

  if (allGroups.length === 0) {
    if (persist) await rememberActivatedView(resolved.view, activation);
    await persistActionDiagnostics({
      ...CLEAR_ACTION_DIAGNOSTICS,
      lastAction: "no_groups",
    });
    return { ok: true, expandedGroups: [], collapsedGroups: [], updateFailures: [] };
  }

  const matches = await selectorMatcherForGroups(resolved.selectors, allGroups);
  const matching = allGroups.filter((group) => matches(group));
  const others = allGroups.filter((group) => !matches(group));
  const selectorText = normalizedSelectors(resolved.selectors).map((selector) => selector.value).join(", ");

  if (matching.length === 0) {
    const updateFailures = await setGroupsCollapsed(allGroups, false);
    if (persist) {
      await rememberActivatedView(resolved.view, activation);
    }
    await persistActionDiagnostics({
      ...CLEAR_ACTION_DIAGNOSTICS,
      lastAction: "no_matching_group",
      missingGroup: selectorText,
      updateFailures,
    });
    if (persist) {
      await setFocusBadge({ text: "!", color: "#FF9800", title: `Tabloupe: ${resolved.name}` });
    }
    return { ok: true, expandedGroups: allGroups.map((group) => group.title), collapsedGroups: [], updateFailures };
  }

  const handoff = await activateMatchingGroups(matching, others);
  if (handoff.failures.length > 0) {
    await persistActionDiagnostics({
      ...CLEAR_ACTION_DIAGNOSTICS,
      lastAction: "activation_failed",
      updateFailures: handoff.failures,
    });
    return { ok: false, expandedGroups: [], collapsedGroups: [], updateFailures: handoff.failures };
  }

  if (!handoff.activated) {
    if (persist) await rememberActivatedView(resolved.view, activation);
    await persistActionDiagnostics({
      ...CLEAR_ACTION_DIAGNOSTICS,
      lastAction: "matching_group_empty",
      emptyGroup: selectorText,
    });
    return { ok: true, expandedGroups: [], collapsedGroups: [], updateFailures: [] };
  }

  // Groups the handoff could not make collapsible (active tab trapped inside,
  // no ungrouped tab to fall back to) stay expanded instead of failing.
  const collapsible = others.filter((group) => !handoff.keepExpanded.has(group.id));
  const groupsToCollapse = collapsible.filter((group) => group.collapsed !== true);
  const [expandFailures, collapseFailures] = await Promise.all([
    setGroupsCollapsed(matching, false),
    setGroupsCollapsed(collapsible, true),
  ]);
  const updateFailures = expandFailures.concat(collapseFailures);
  if (persist) {
    await rememberActivatedView(resolved.view, activation);
  }
  await persistActionDiagnostics({
    ...CLEAR_ACTION_DIAGNOSTICS,
    lastAction: updateFailures.length === 0 ? "applied" : "applied_with_errors",
    expandedGroups: matching.map((group) => group.title),
    collapsedGroups: collapsible.map((group) => group.title),
    updateFailures,
  });
  if (persist) {
    await setFocusBadge({
      text: updateFailures.length === 0 ? resolved.badgeText : "!",
      color: updateFailures.length === 0 ? resolved.badgeColor : "#FF9800",
      title: `Tabloupe: ${resolved.name}`,
    });
  }
  const result = {
    ok: true,
    expandedGroups: matching.map((group) => group.title),
    collapsedGroups: collapsible.map((group) => group.title),
    updateFailures,
  };
  const collapsedNow = groupsToCollapse.filter((group) => group.collapsed === true);
  discardCollapsedGroupTabs(collapsedNow).catch(() => {});
  return result;
}

function applyResolvedToGroups(resolved, allGroups, activation, options) {
  return withGroupingLocks(allGroups.map((group) => group.windowId), () =>
    applyResolvedToGroupsUnlocked(resolved, allGroups, activation, options)
  );
}

async function activateWithWindowProfiles(resolved, activation) {
  const allGroups = await browser.tabGroups.query({});
  const byWindow = new Map();
  for (const group of allGroups) {
    if (typeof group.windowId !== "number") continue;
    if (!byWindow.has(group.windowId)) byWindow.set(group.windowId, []);
    byWindow.get(group.windowId).push(group);
  }
  const aggregate = { expandedGroups: [], collapsedGroups: [], updateFailures: [], windowFailures: [] };
  let removedStaleProfile = false;
  for (const [windowId, groups] of byWindow.entries()) {
    const profile = getWindowProfile(windowId);
    if (profile.kind === "none") continue;
    let windowResolved = resolved;
    if (profile.kind === "lens") {
      const profileResolved = await resolveActivation({ kind: "lens", lensId: profile.lensId }, windowId);
      if (profileResolved.ok) {
        windowResolved = profileResolved;
      } else {
        // The lens was deleted after this session-scoped override was saved.
        // Fall back to the requested automation view instead of skipping the
        // physical window, and remove the stale mirror for future activations.
        windowProfileOverrides.delete(windowId);
        removedStaleProfile = true;
      }
    }
    const result = await applyResolvedToGroups(windowResolved, groups, activation, { persist: false });
    if (result.ok === false) {
      aggregate.windowFailures.push(windowId);
      aggregate.updateFailures.push(...result.updateFailures);
      continue;
    }
    aggregate.expandedGroups.push(...result.expandedGroups);
    aggregate.collapsedGroups.push(...result.collapsedGroups);
    aggregate.updateFailures.push(...result.updateFailures);
  }
  if (removedStaleProfile) {
    await persistSessionWindowState();
  }
  await rememberActivatedView(resolved.view, activation);
  await persistActionDiagnostics({
    ...CLEAR_ACTION_DIAGNOSTICS,
    groupTitles: allGroups.map((group) => group.title),
    expandedGroups: aggregate.expandedGroups,
    collapsedGroups: aggregate.collapsedGroups,
    updateFailures: aggregate.updateFailures,
    windowFailures: aggregate.windowFailures,
    lastAction: aggregate.windowFailures.length === 0
      ? (aggregate.updateFailures.length === 0 ? "applied" : "applied_with_errors")
      : "activation_partial",
  });
  await setFocusBadge({
    text: aggregate.updateFailures.length === 0 && aggregate.windowFailures.length === 0 ? resolved.badgeText : "!",
    color: aggregate.updateFailures.length === 0 && aggregate.windowFailures.length === 0 ? resolved.badgeColor : "#FF9800",
    title: `Tabloupe: ${resolved.name}`,
  });
  return aggregate.windowFailures.length === 0;
}

async function activateView(view, activation = {}) {
  await sessionStateReady;
  const resolved = await resolveActivation(view, activation.windowId);
  if (!resolved.ok) {
    return false;
  }
  if (resolved.view.kind === "transient") await handleTimedCancel();
  const sessionSnapshot = isPersistedView(resolved.view)
    ? await browser.storage.local.get([
      FOCUS_SESSION_HISTORY_KEY,
      "activeView",
      "lastActivation",
      "expandedGroups",
      "collapsedGroups",
    ])
    : null;
  const automationWithProfiles = activation.trigger !== "manual" && activation.trigger !== "timed" &&
    resolved.view.kind !== "transient" &&
    windowProfileOverrides.size > 0;
  if (automationWithProfiles) {
    const applied = await activateWithWindowProfiles(resolved, activation);
    if (applied && isPersistedView(resolved.view)) {
      await recordActivationSession(resolved.view, activation, sessionSnapshot);
    }
    return applied;
  }
  const query = resolved.view.kind === "transient" && typeof activation.windowId === "number"
    ? { windowId: activation.windowId }
    : {};
  const allGroups = await browser.tabGroups.query(query);
  await browser.storage.local.set({
    groupTitles: allGroups.map((group) => group.title),
  });
  const result = await applyResolvedToGroups(resolved, allGroups, activation, { persist: true });
  if (result.ok !== false && isPersistedView(resolved.view)) {
    await recordActivationSession(resolved.view, activation, sessionSnapshot);
  }
  return result.ok !== false;
}

// ── AI tab grouping ────────────────────────────────────────
// Sends ungrouped-tab metadata to mac-command-centre, which clusters them with
// Apple's on-device model (FoundationModels) and returns named topic groups.

function nextGroupingRequestId() {
  groupingRequestSeq += 1;
  return `g${groupingRequestSeq}-${Date.now()}`;
}

function tryResolveGroupingResponse(msg) {
  if (!isRecord(msg) || msg.type !== "groupTabsResult") {
    return false;
  }
  resolveGroupingResponse(msg);
  return true;
}

function resolveGroupingResponse(msg) {
  if (typeof msg.id !== "string") {
    return;
  }
  const pending = pendingGroupingRequests.get(msg.id);
  if (!pending) {
    return;
  }
  clearTimeout(pending.timer);
  pendingGroupingRequests.delete(msg.id);
  pending.resolve(msg);
}

function rejectPendingGrouping(error) {
  const entries = Array.from(pendingGroupingRequests.values());
  pendingGroupingRequests.clear();
  for (const entry of entries) {
    clearTimeout(entry.timer);
    entry.reject(error);
  }
}

function groupingUnavailableCode() {
  if (socket && socket.readyState === WebSocket.OPEN && socketAuthState === BUS_AUTH_STATES.AWAITING_AUTH_OK) {
    return "pairing_pending";
  }
  if (pairingStatus === BUS_PAIRING_STATUSES.PAIRING_FAILED) {
    return "pairing_failed";
  }
  if (pairingStatus === BUS_PAIRING_STATUSES.PAIRING_REQUIRED) {
    return "pairing_required";
  }
  return "daemon_disconnected";
}

async function promoteOpenSocketToLegacy() {
  if (!socket || socket.readyState !== WebSocket.OPEN || socketAuthState !== BUS_AUTH_STATES.UNAUTHENTICATED) {
    return;
  }
  // Never downgrade a token-configured connection to LEGACY: pairing is
  // mandatory once a busToken exists, and an AI request racing the daemon's
  // `hello` must not bypass the HMAC handshake. Leave the socket unauthenticated
  // (pairing pending) so `hello` can still start auth.
  const token = await getBusToken();
  // A `hello`/auth frame may have arrived while awaiting the token read.
  if (token || socketAuthState !== BUS_AUTH_STATES.UNAUTHENTICATED) {
    return;
  }
  socketAuthState = BUS_AUTH_STATES.LEGACY;
  setPairingStatus(BUS_PAIRING_STATUSES.LEGACY).catch((error) => {
    console.error("Pairing status error:", error);
  });
  publishLensStateSoon();
}

async function requestTabGrouping(tabsPayload, promptOverride) {
  await promoteOpenSocketToLegacy();
  if (!canUseBusSocket()) {
    throw new Error(groupingUnavailableCode());
  }
  const id = nextGroupingRequestId();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingGroupingRequests.delete(id);
      reject(new Error("grouping_timeout"));
    }, GROUPING_TIMEOUT_MS);
    pendingGroupingRequests.set(id, { resolve, reject, timer });
    try {
      const message = { type: "groupTabs", schemaVersion: 1, id, tabs: tabsPayload };
      const prompt = normalizeGroupingPrompt(promptOverride);
      if (prompt) {
        message.prompt = prompt;
      }
      socket.send(JSON.stringify(message));
    } catch (error) {
      clearTimeout(timer);
      pendingGroupingRequests.delete(id);
      reject(error);
    }
  });
}

function isUngroupedTab(tab) {
  // Firefox (139+) reports groupId === -1 for tabs not in any group. Fail closed:
  // an unknown group state is treated as grouped and left untouched.
  return tab.groupId === -1;
}

async function collectGroupableTabs(windowId) {
  const targetWindow = typeof windowId === "number" ? windowId : browser.windows.WINDOW_ID_CURRENT;
  const tabs = await browser.tabs.query({ windowId: targetWindow });
  return tabs.filter((tab) =>
    !tab.pinned &&
    isUngroupedTab(tab) &&
    typeof tab.url === "string" &&
    GROUPABLE_URL.test(tab.url)
  );
}

function mapProposalToGroups(proposalGroups, candidates) {
  if (!Array.isArray(proposalGroups)) {
    return [];
  }
  const groups = [];
  const seen = new Set();
  let colorIndex = 0;
  for (const proposal of proposalGroups) {
    if (!isRecord(proposal) || typeof proposal.topic !== "string") {
      continue;
    }
    const topic = proposal.topic.trim();
    if (topic === "") {
      continue;
    }
    const indices = Array.isArray(proposal.tabIndices) ? proposal.tabIndices : [];
    const tabs = [];
    for (const index of indices) {
      if (!Number.isInteger(index) || index < 0 || index >= candidates.length || seen.has(index)) {
        continue;
      }
      const tab = candidates[index];
      if (tab && typeof tab.id === "number") {
        seen.add(index);
        tabs.push({ id: tab.id, title: typeof tab.title === "string" && tab.title !== "" ? tab.title : tab.url });
      }
    }
    if (tabs.length === 0) {
      continue;
    }
    groups.push({
      topic,
      color: TAB_GROUP_COLORS[colorIndex % TAB_GROUP_COLORS.length],
      tabs,
    });
    colorIndex += 1;
  }
  return groups;
}

function describeGroupingError(code) {
  switch (code) {
    case "daemon_disconnected":
      return "Not connected to mac-command-centre.";
    case "pairing_pending":
      return "Still pairing with mac-command-centre. Try again in a moment.";
    case "pairing_failed":
      return "Pairing with mac-command-centre failed. Check the pairing token.";
    case "pairing_required":
      return "Enter the mac-command-centre pairing token in Options.";
    case "grouping_timeout":
      return "The on-device model took too long to respond.";
    default:
      return "Could not reach the AI tab grouping service.";
  }
}

// Resolves the active provider. A valid custom provider is used directly via
// fetch; otherwise we fall back to Foundation (on-device, routed to the daemon).
async function getProvider() {
  const stored = await browser.storage.local.get(AI_PROVIDER_KEY);
  const provider = stored[AI_PROVIDER_KEY];
  if (
    isRecord(provider) &&
    provider.kind === "custom" &&
    typeof provider.baseURL === "string" && provider.baseURL !== "" &&
    typeof provider.model === "string" && provider.model !== ""
  ) {
    return {
      kind: "custom",
      baseURL: provider.baseURL,
      model: provider.model,
      apiKey: typeof provider.apiKey === "string" ? provider.apiKey : "",
    };
  }
  return { kind: "foundation" };
}

// Tab titles are attacker-influenced (any page controls its own <title>):
// collapse whitespace so a title can't fake extra prompt lines and cap the
// length. Titleless tabs fall back to the host only — a raw URL can embed
// query-string secrets (sign-in links, OAuth callbacks) that must not reach
// a cloud provider's request logs.
function sanitizeTabTitle(title) {
  return title.replace(/\s+/g, " ").trim().slice(0, 200);
}

function buildGroupingPrompt(payload) {
  const lines = ["Tabs to organize (index: title [host]):"];
  for (const tab of payload) {
    let host = "";
    try {
      host = new URL(tab.url).host;
    } catch (error) {
      host = "";
    }
    const cleaned = typeof tab.title === "string" ? sanitizeTabTitle(tab.title) : "";
    const title = cleaned !== "" ? cleaned : host || "(untitled)";
    lines.push(`${tab.index}: ${title}${host ? ` [${host}]` : ""}`);
  }
  return lines.join("\n");
}

// Pulls the JSON object/array out of model content that may be fenced or prose-wrapped.
function extractGroupingJSON(content) {
  let text = content.trim();
  if (text.startsWith("```")) {
    const newline = text.indexOf("\n");
    if (newline !== -1) {
      text = text.slice(newline + 1);
    }
    const fence = text.lastIndexOf("```");
    if (fence !== -1) {
      text = text.slice(0, fence);
    }
    text = text.trim();
  }
  const opens = [text.indexOf("{"), text.indexOf("[")].filter((i) => i >= 0);
  const start = opens.length ? Math.min(...opens) : -1;
  const end = Math.max(text.lastIndexOf("}"), text.lastIndexOf("]"));
  return start >= 0 && end >= start ? text.slice(start, end + 1) : text;
}

function parseGroupsFromContent(content) {
  let parsed;
  try {
    parsed = JSON.parse(extractGroupingJSON(content));
  } catch (error) {
    return [];
  }
  let entries;
  if (isRecord(parsed) && Array.isArray(parsed.groups)) {
    entries = parsed.groups;
  } else if (Array.isArray(parsed)) {
    entries = parsed;
  } else {
    return [];
  }
  const groups = [];
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry.topic !== "string") {
      continue;
    }
    const indices = Array.isArray(entry.tabIndices)
      ? entry.tabIndices
          // Only exact integer tokens: parseInt would accept "1abc" or "2.9"
          // and silently drop a tab into the wrong topic.
          .map((value) => {
            if (typeof value === "number") return value;
            const text = typeof value === "string" ? value.trim() : "";
            return /^-?\d+$/.test(text) ? Number(text) : NaN;
          })
          .filter((n) => Number.isInteger(n))
      : [];
    groups.push({ topic: entry.topic, tabIndices: indices });
  }
  return groups;
}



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

async function getGroupingPromptOverride() {
  const stored = await browser.storage.local.get(AI_GROUPING_PROMPT_KEY);
  return normalizeGroupingPrompt(stored[AI_GROUPING_PROMPT_KEY]);
}

// The user's stored prompt fully replaces the default when set; an empty
// override uses the built-in GROUPING_SYSTEM_PROMPT.
function buildGroupingSystemPrompt(promptOverride) {
  const override = normalizeGroupingPrompt(promptOverride);
  return override || GROUPING_SYSTEM_PROMPT;
}
// Calls an OpenAI-compatible endpoint directly from the extension. Returns raw
// [{topic, tabIndices}]; throws an Error with a `code` and a friendly message.
async function cloudCluster(payload, provider, systemPrompt) {
  const endpoint = provider.baseURL.replace(/\/+$/, "") + "/chat/completions";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GROUPING_TIMEOUT_MS);
  let response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        ...(provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: provider.model,
        temperature: 0.2,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: systemPrompt || GROUPING_SYSTEM_PROMPT },
          { role: "user", content: buildGroupingPrompt(payload) },
        ],
      }),
    });
  } catch (error) {
    const aborted = error && error.name === "AbortError";
    const wrapped = new Error(
      aborted
        ? "The provider took too long to respond."
        : "Could not reach the provider. Check the URL and grant host access in options."
    );
    wrapped.code = aborted ? "cloud_timeout" : "cloud_unreachable";
    throw wrapped;
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    const wrapped = new Error(
      `Provider returned HTTP ${response.status}.${response.status === 401 ? " Check your API key." : ""}`
    );
    wrapped.code = `cloud_http_${response.status}`;
    throw wrapped;
  }
  let data;
  try {
    data = await response.json();
  } catch (error) {
    const wrapped = new Error("Provider returned invalid JSON.");
    wrapped.code = "cloud_bad_json";
    throw wrapped;
  }
  const content = data && data.choices && data.choices[0] && data.choices[0].message
    ? data.choices[0].message.content
    : undefined;
  if (typeof content !== "string") {
    const wrapped = new Error("Provider response was not a chat completion.");
    wrapped.code = "cloud_malformed";
    throw wrapped;
  }
  return parseGroupsFromContent(content);
}

async function computeTabGrouping(windowId, explicitTabs) {
  const candidates = Array.isArray(explicitTabs) ? explicitTabs : await collectGroupableTabs(windowId);
  if (candidates.length < 2) {
    const message = Array.isArray(explicitTabs)
      ? "Select at least 2 web tabs to organize."
      : "Open at least 2 ungrouped tabs to organize.";
    return { ok: false, error: "not_enough_tabs", message };
  }

  const payload = candidates.map((tab, index) => ({
    index,
    title: typeof tab.title === "string" ? tab.title : "",
    url: tab.url,
  }));

  const provider = await getProvider();
  const promptOverride = await getGroupingPromptOverride();
  const systemPrompt = buildGroupingSystemPrompt(promptOverride);
  let raw;
  if (provider.kind === "custom") {
    try {
      raw = await cloudCluster(payload, provider, systemPrompt);
    } catch (error) {
      return { ok: false, error: error.code || "cloud_failed", message: error.message || "Cloud provider failed." };
    }
  } else {
    let response;
    try {
      response = await requestTabGrouping(payload, promptOverride);
    } catch (error) {
      return { ok: false, error: error.message || "grouping_failed", message: describeGroupingError(error.message) };
    }
    if (!isRecord(response) || response.ok !== true) {
      return {
        ok: false,
        error: (response && response.error) || "grouping_failed",
        message: (response && response.message) || "Could not organize tabs.",
      };
    }
    raw = response.groups;
  }

  const groups = mapProposalToGroups(raw, candidates);
  if (groups.length === 0) {
    return { ok: false, error: "empty_result", message: "No groups were returned for these tabs." };
  }
  return { ok: true, groups };
}

function normalizeTabGroupColor(color, fallback = null) {
  if ([...TAB_GROUP_COLORS, "grey"].includes(color)) {
    return color;
  }
  return TAB_GROUP_COLORS.includes(fallback) ? fallback : null;
}

// Throws when the group inventory cannot be read: an empty Map would otherwise
// be taken as proof that no same-title group exists, and the caller would create
// a duplicate.
async function tabGroupsByTitle(windowId) {
  const existingByTitle = new Map();
  if (browser.tabGroups && typeof browser.tabGroups.query === "function") {
    const query = typeof windowId === "number" ? { windowId } : {};
    let existing;
    try {
      existing = await browser.tabGroups.query(query);
    } catch (error) {
      const failure = new Error("Reading existing tab groups failed.");
      failure.code = "group_lookup_failed";
      failure.cause = error;
      throw failure;
    }
    for (const group of existing) {
      if (typeof group.title === "string" && group.title !== "" && !existingByTitle.has(group.title)) {
        existingByTitle.set(group.title, group);
      }
    }
  }
  return existingByTitle;
}

function normalizePendingGroupMetadata(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((entry) => isRecord(entry) &&
    typeof entry.token === "string" && entry.token !== "" &&
    typeof entry.title === "string" && entry.title !== "" &&
    Array.isArray(entry.tabIds) &&
    entry.tabIds.length > 0 &&
    entry.tabIds.every((id) => typeof id === "number"));
}

async function readPendingGroupMetadata() {
  if (!sessionStore) {
    return pendingGroupMetadataMemory;
  }
  const stored = await sessionStore.get(PENDING_GROUP_METADATA_KEY);
  return normalizePendingGroupMetadata(stored[PENDING_GROUP_METADATA_KEY]);
}

// Every change is a read-modify-write of one list, so serialize them: two
// grouping calls in different windows must not drop each other's records.
function updatePendingGroupMetadata(change) {
  const update = pendingGroupMetadataQueue.then(async () => {
    const next = change(await readPendingGroupMetadata());
    if (!sessionStore) {
      pendingGroupMetadataMemory = next;
      return;
    }
    await sessionStore.set({ [PENDING_GROUP_METADATA_KEY]: next });
  });
  pendingGroupMetadataQueue = update.catch(() => {});
  return update;
}

// Recorded before tabs.group, so an interruption at any point in the
// create-then-title transaction leaves enough to find the orphan group again:
// the intended metadata plus the tab ids that tabs.group moves into it.
async function beginPendingGroupMetadata(record) {
  const token = `pgm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  inFlightGroupMetadataTokens.add(token);
  try {
    await updatePendingGroupMetadata((entries) =>
      [...entries, { token, ...record }].slice(-MAX_PENDING_GROUP_METADATA));
    return token;
  } catch (error) {
    // Best effort: losing the record only costs resumability, so the grouping
    // itself must still go ahead.
    inFlightGroupMetadataTokens.delete(token);
    console.error("Pending tab-group metadata record failed:", error);
    return null;
  }
}

async function clearPendingGroupMetadata(token) {
  if (token === null) {
    return;
  }
  inFlightGroupMetadataTokens.delete(token);
  try {
    await updatePendingGroupMetadata((entries) => entries.filter((entry) => entry.token !== token));
  } catch (error) {
    console.error("Pending tab-group metadata clear failed:", error);
  }
}

// The title write failed after Firefox created the group: pin the record to that
// exact group and hand it to recovery.
async function releasePendingGroupMetadata(token, groupId) {
  if (token === null) {
    return;
  }
  inFlightGroupMetadataTokens.delete(token);
  try {
    await updatePendingGroupMetadata((entries) =>
      entries.map((entry) => (entry.token === token ? { ...entry, groupId } : entry)));
  } catch (error) {
    console.error("Pending tab-group metadata update failed:", error);
  }
}

// Which untitled group, if any, a record may finish. Recovery must never rename
// a group someone else owns, so only two groups qualify: the exact group a
// failed title write recorded, or, when the page died before learning the id,
// an untitled group holding exactly the recorded tabs that are still open (the
// group tabs.group produces). A titled group is finished or someone else's.
function pendingGroupOrphanId(entry, groupsById, groupIdByTab) {
  const untitled = (groupId) => {
    const group = groupsById.get(groupId);
    return Boolean(group) && (typeof group.title !== "string" || group.title === "");
  };
  if (typeof entry.groupId === "number") {
    return untitled(entry.groupId) ? entry.groupId : null;
  }
  const recorded = [...new Set(entry.tabIds)].filter((tabId) => groupIdByTab.has(tabId));
  if (recorded.length === 0) {
    return null;
  }
  const groupId = groupIdByTab.get(recorded[0]);
  if (typeof groupId !== "number" || !untitled(groupId)) {
    return null;
  }
  let members = 0;
  for (const memberGroupId of groupIdByTab.values()) {
    if (memberGroupId === groupId) members += 1;
  }
  const exact = members === recorded.length && recorded.every((tabId) => groupIdByTab.get(tabId) === groupId);
  return exact ? groupId : null;
}

// Finishes tab groups that Firefox created but that never got their title. Runs
// at startup and at the head of every grouping entry point, so a retried bus
// request or AI apply sees a properly titled group to merge into instead of
// classifying its own tabs as already_grouped_elsewhere.
async function reconcilePendingGroupMetadata() {
  let entries;
  try {
    entries = (await readPendingGroupMetadata())
      .filter((entry) => !inFlightGroupMetadataTokens.has(entry.token));
  } catch (error) {
    console.error("Pending tab-group metadata read failed:", error);
    return;
  }
  if (entries.length === 0) {
    return;
  }
  let groupIdByTab;
  let groupsById;
  try {
    const tabs = await browser.tabs.query({});
    const groups = await browser.tabGroups.query({});
    groupIdByTab = new Map(tabs.map((tab) => [tab.id, tab.groupId]));
    groupsById = new Map(groups.map((group) => [group.id, group]));
  } catch (error) {
    // Without a trustworthy inventory we cannot tell a finished group from an
    // orphan; keep every record and try again on the next pass.
    console.error("Pending tab-group metadata reconciliation failed:", error);
    return;
  }
  const settled = new Set();
  for (const entry of entries) {
    const orphanId = pendingGroupOrphanId(entry, groupsById, groupIdByTab);
    if (orphanId === null) {
      // Finished earlier, never created, or no longer provably ours. Dropping
      // the record keeps it from retitling an unrelated group later.
      settled.add(entry.token);
      continue;
    }
    const update = { title: entry.title };
    if (typeof entry.color === "string" && entry.color) {
      update.color = entry.color;
    }
    try {
      await browser.tabGroups.update(orphanId, update);
      settled.add(entry.token);
    } catch (error) {
      console.error("Completing an orphaned tab group failed:", orphanId, error);
    }
  }
  if (settled.size === 0) {
    return;
  }
  try {
    await updatePendingGroupMetadata((current) => current.filter((entry) => !settled.has(entry.token)));
  } catch (error) {
    console.error("Pending tab-group metadata prune failed:", error);
  }
}

async function createOrMergeTabGroup({ title, color, tabIds, windowId, existingByTitle, defaultColor = null }) {
  const existing = existingByTitle.get(title);
  if (existing) {
    // Append to the existing group; leave its title and color intact.
    await browser.tabs.group({ groupId: existing.id, tabIds });
    return existing;
  }

  const update = { title };
  const normalizedColor = normalizeTabGroupColor(color, defaultColor);
  if (normalizedColor) {
    update.color = normalizedColor;
  }
  const pendingToken = await beginPendingGroupMetadata({
    title,
    color: normalizedColor,
    tabIds: tabIds.filter((id) => typeof id === "number"),
  });
  let groupId;
  try {
    groupId = await browser.tabs.group({ tabIds });
  } catch (error) {
    // No group was created, so nothing is owed. A record left behind would let
    // recovery retitle whatever untitled group those tabs still sit in.
    await clearPendingGroupMetadata(pendingToken);
    throw error;
  }
  try {
    await browser.tabGroups.update(groupId, update);
  } catch (error) {
    // Firefox already created the group and moved the tabs in. Retry the
    // metadata once; if it still fails, report the failure with the orphan's id
    // rather than pretending nothing happened, and hand the pending record to
    // recovery so the next grouping pass or wake completes it. We deliberately do
    // not ungroup the tabs: Tab Search grouping can include tabs that belonged
    // to another group, and undoing membership would destroy that state.
    try {
      await browser.tabGroups.update(groupId, update);
    } catch (retryError) {
      retryError.groupId = groupId;
      retryError.windowId = typeof windowId === "number" ? windowId : null;
      console.error("Tab group metadata update failed; group left untitled:", groupId, retryError);
      await releasePendingGroupMetadata(pendingToken, groupId);
      throw retryError;
    }
  }
  await clearPendingGroupMetadata(pendingToken);
  return { id: groupId, windowId, title, color: normalizedColor };
}

function stripUrlFragment(url) {
  const index = url.indexOf("#");
  return index === -1 ? url : url.slice(0, index);
}

async function collectNormalWindowTabs() {
  const usable = (tabs) => tabs
    .filter((tab) => typeof tab.id === "number" && typeof tab.windowId === "number" && typeof tab.url === "string");
  if (browser.windows && typeof browser.windows.getAll === "function") {
    const windows = await browser.windows.getAll({ populate: true, windowTypes: ["normal"] });
    return usable(windows
      .filter((window) => !window.type || window.type === "normal")
      .flatMap((window) => Array.isArray(window.tabs) ? window.tabs : []));
  }
  // No windows API: a window-type-filtered tab query is the only safe fallback.
  // A bare tabs.query({}) would expose popup/private windows to an operation
  // that is defined for normal windows only, so a failure here must propagate
  // instead of widening the scope.
  return usable(await browser.tabs.query({ windowType: "normal" }));
}

function matchCreateTabGroupTabs(urls, tabs) {
  const exactByUrl = new Map();
  const fragmentlessByUrl = new Map();
  for (const tab of tabs) {
    const exact = exactByUrl.get(tab.url);
    if (exact) {
      exact.push(tab);
    } else {
      exactByUrl.set(tab.url, [tab]);
    }
    const fragmentless = stripUrlFragment(tab.url);
    const fragmentMatches = fragmentlessByUrl.get(fragmentless);
    if (fragmentMatches) {
      fragmentMatches.push(tab);
    } else {
      fragmentlessByUrl.set(fragmentless, [tab]);
    }
  }

  const matchedTabs = [];
  const matchedIds = new Set();
  const skipped = [];
  for (const url of urls) {
    const exact = exactByUrl.get(url) || [];
    const candidates = exact.length > 0
      ? exact
      : (fragmentlessByUrl.get(stripUrlFragment(url)) || []);
    if (candidates.length === 0) {
      skipped.push({ url, reason: "not_found" });
      continue;
    }
    for (const tab of candidates) {
      if (!matchedIds.has(tab.id)) {
        matchedIds.add(tab.id);
        matchedTabs.push(tab);
      }
    }
  }
  return { matchedTabs, skipped };
}

function noTabsMatchedResult(windowId, skipped) {
  return {
    ok: false,
    groupId: null,
    windowId,
    grouped: [],
    skipped,
    error: "no_tabs_matched",
  };
}

async function createTabGroupFromRequest(request) {
  let targetWindowId = request.windowId;
  if (targetWindowId === null) {
    const initialTabs = await collectNormalWindowTabs();
    const initialMatch = matchCreateTabGroupTabs(request.urls, initialTabs);
    if (initialMatch.matchedTabs.length === 0) {
      return noTabsMatchedResult(request.windowId, initialMatch.skipped);
    }
    targetWindowId = initialMatch.matchedTabs[0].windowId;
  }

  return withGroupingLock(targetWindowId, async () => {
    // Finish any group a previous attempt created but never titled, so a retry
    // of this very request merges into it instead of reporting its own tabs as
    // already_grouped_elsewhere.
    await reconcilePendingGroupMetadata();
    const tabs = await collectNormalWindowTabs();
    const { matchedTabs, skipped } = matchCreateTabGroupTabs(request.urls, tabs);
    if (matchedTabs.length === 0) {
      return noTabsMatchedResult(targetWindowId, skipped);
    }

    const existingByTitle = await tabGroupsByTitle(targetWindowId);
    const targetGroup = existingByTitle.get(request.title) || null;
    const grouped = [];
    const pendingGrouped = [];
    const tabIds = [];
    let groupId = targetGroup ? targetGroup.id : null;

    for (const tab of matchedTabs) {
      if (tab.windowId !== targetWindowId) {
        skipped.push({ url: tab.url, reason: "cross_window" });
        continue;
      }
      if (tab.pinned) {
        skipped.push({ url: tab.url, reason: "pinned" });
        continue;
      }
      if (typeof tab.groupId === "number" && tab.groupId !== -1) {
        if (targetGroup && tab.groupId === targetGroup.id) {
          grouped.push(tab.url);
        } else {
          skipped.push({ url: tab.url, reason: "already_grouped_elsewhere" });
        }
        continue;
      }
      tabIds.push(tab.id);
      pendingGrouped.push(tab.url);
    }

    if (tabIds.length > 0) {
      const group = await createOrMergeTabGroup({
        title: request.title,
        color: request.color,
        tabIds,
        windowId: targetWindowId,
        existingByTitle,
      });
      groupId = group.id;
      grouped.push(...pendingGrouped);
    }

    if (grouped.length === 0) {
      return {
        ok: false,
        groupId,
        windowId: targetWindowId,
        grouped,
        skipped,
        error: "no_tabs_matched",
      };
    }

    return {
      ok: true,
      groupId,
      windowId: targetWindowId,
      grouped,
      skipped,
      error: null,
    };
  });
}

async function applyTabGrouping(groups, windowId, { groupableOnly = false } = {}) {
  return withGroupingLock(windowId, async () => {
    const applied = [];
    const failures = [];
    // Merge into an existing same-named group (manual or a prior AI run) instead
    // of spawning a duplicate. Snapshot inside the per-window lock so a
    // concurrent grouping entry point can't have created the same title between
    // our query and create.
    let existingByTitle;
    try {
      // Title an orphan from an interrupted run first, so the snapshot below
      // sees it and merges instead of creating a duplicate.
      await reconcilePendingGroupMetadata();
      existingByTitle = await tabGroupsByTitle(windowId);
    } catch (error) {
      // Without a trustworthy snapshot we would create duplicate same-title
      // groups; fail the whole batch instead.
      console.error("AI tab group apply aborted:", error);
      return { applied: [], failures: groups.map((group) => group.topic), error: "group_lookup_failed" };
    }
    for (const group of groups) {
      const liveIds = groupableOnly
        ? new Set((await collectGroupableTabs(windowId)).map((tab) => tab.id))
        : null;
      const tabIds = group.tabs.map((tab) => tab.id).filter((id) => typeof id === "number" && (!liveIds || liveIds.has(id)));
      if (tabIds.length === 0) {
        if (groupableOnly) failures.push(group.topic);
        continue;
      }
      try {
        const created = await createOrMergeTabGroup({
          title: group.topic,
          color: group.color,
          tabIds,
          windowId,
          existingByTitle,
          defaultColor: TAB_GROUP_COLORS[0],
        });
        // Keep the snapshot current so a later proposal with the same title
        // merges into this group instead of creating a duplicate.
        if (created && typeof group.topic === "string" && !existingByTitle.has(group.topic)) {
          existingByTitle.set(group.topic, created);
        }
        applied.push(group.topic);
      } catch (error) {
        console.error("AI tab group apply error:", group.topic, error);
        failures.push(group.topic);
      }
    }
    return { applied, failures };
  });
}

async function aiGroupingEnabled() {
  const stored = await browser.storage.local.get(AI_GROUPING_ENABLED_KEY);
  return stored[AI_GROUPING_ENABLED_KEY] === true;
}

async function discardCollapsedTabsEnabled() {
  const stored = await browser.storage.local.get(DISCARD_COLLAPSED_TABS_KEY);
  return stored[DISCARD_COLLAPSED_TABS_KEY] === true;
}

async function aiPinToFocusEnabled() {
  const stored = await browser.storage.local.get(AI_PIN_TO_FOCUS_KEY);
  return stored[AI_PIN_TO_FOCUS_KEY] === true;
}

async function aiAutoGroupEnabled() {
  const stored = await browser.storage.local.get(AI_AUTO_GROUP_KEY);
  return stored[AI_AUTO_GROUP_KEY] === true;
}

async function activeFocusName() {
  const activeView = await getActiveView();
  if (activeView.kind !== "lens") {
    return null;
  }
  const lens = (await getLenses()).find((candidate) => candidate.id === activeView.lensId);
  return lens ? lens.name : null;
}

async function pinTopicsToActiveFocus(topics) {
  if (topics.length === 0 || !(await aiPinToFocusEnabled())) {
    return;
  }
  const activeView = await getActiveView();
  if (activeView.kind !== "lens") {
    return;
  }
  const lenses = await getLenses();
  const index = lenses.findIndex((lens) => lens.id === activeView.lensId);
  if (index === -1) {
    return;
  }
  const selectors = normalizedSelectors(lenses[index].groupSelectors);
  const seen = new Set(selectors.map((selector) => `${selector.type}\u0000${selector.value}`));
  let changed = false;
  for (const topic of topics) {
    if (typeof topic !== "string" || topic.trim() === "") {
      continue;
    }
    const value = topic.trim();
    const key = `title\u0000${value}`;
    if (!seen.has(key)) {
      selectors.push({ type: "title", value });
      seen.add(key);
      changed = true;
    }
  }
  if (changed) {
    lenses[index] = { ...lenses[index], groupSelectors: selectors, updatedAt: Date.now() };
    await saveLenses(lenses);
  }
}

let nextProposalGen = 0;

function bumpProposalGen(windowId) {
  if (typeof windowId !== "number") {
    return;
  }
  proposalGenByWindow.set(windowId, ++nextProposalGen);
}

function currentProposalGen(windowId) {
  if (typeof windowId !== "number") {
    return 0;
  }
  let generation = proposalGenByWindow.get(windowId);
  if (generation === undefined) {
    generation = ++nextProposalGen;
    proposalGenByWindow.set(windowId, generation);
  }
  return generation;
}

function cachedProposal(windowId) {
  const entry = lastProposalByWindow.get(windowId);
  if (!entry) {
    return null;
  }
  if (Date.now() - entry.ts > PROPOSAL_TTL_MS) {
    lastProposalByWindow.delete(windowId);
    return null;
  }
  return entry.groups;
}


async function handleGroupState(windowId) {
  const [enabled, candidates, provider, pinToFocus, activeFocus, autoGroup] = await Promise.all([
    aiGroupingEnabled(),
    collectGroupableTabs(windowId),
    getProvider(),
    aiPinToFocusEnabled(),
    activeFocusName(),
    aiAutoGroupEnabled(),
  ]);
  return {
    enabled,
    groupableCount: candidates.length,
    proposal: cachedProposal(windowId),
    providerKind: provider.kind,
    pinToFocus,
    activeFocus,
    autoGroup,
  };
}

function handleGroupClear(windowId) {
  if (typeof windowId === "number") {
    lastProposalByWindow.delete(windowId);
    // Invalidate any preview still computing so it cannot repopulate the cache
    // with the proposal the user just dismissed.
    bumpProposalGen(windowId);
  }
  return { ok: true };
}

async function handleGroupPreview(windowId) {
  if (!(await aiGroupingEnabled())) {
    return { ok: false, error: "disabled", message: "AI tab grouping is turned off." };
  }
  // Resolve an absent windowId to a concrete id up front so this preview and a
  // concurrent auto-group run for the same physical window key the shared
  // inflightPreviews map identically — otherwise a popup preview stored under
  // "current" would not de-duplicate against a numeric-id auto-group run, and
  // both would cluster the same tabs at once.
  if (typeof windowId !== "number" && browser.windows && typeof browser.windows.getCurrent === "function") {
    const currentWindow = await browser.windows.getCurrent().catch(() => null);
    if (currentWindow && typeof currentWindow.id === "number") {
      windowId = currentWindow.id;
    }
  }
  // Collapse concurrent previews for the same window onto one in-flight request
  // so re-opening the popup or clicking Regroup mid-compute can't fan out
  // duplicate daemon/LLM calls. The cache key tolerates an absent windowId.
  const key = typeof windowId === "number" ? windowId : "current";
  const existing = inflightPreviews.get(key);
  if (existing) {
    return existing;
  }
  const work = (async () => {
    // An auto-group pass may already be clustering this window. Wait for it so
    // we don't run a second clustering pass over the same tabs; the preview
    // then covers whatever remains ungrouped.
    if (typeof windowId === "number") {
      const auto = autoGroupInflight.get(windowId);
      if (auto) {
        await auto.catch(() => {});
      }
    }
    const gen = currentProposalGen(windowId);
    const result = await computeTabGrouping(windowId);
    if (result.ok) {
      await clearLastError();
      // Only cache if no dismiss/apply/window-close invalidated this proposal
      // while it was computing.
      if (typeof windowId === "number" && proposalGenByWindow.get(windowId) === gen) {
        lastProposalByWindow.set(windowId, { groups: result.groups, ts: Date.now() });
      }
    } else {
      await setLastError(result.error, result.message);
    }
    return result;
  })();
  inflightPreviews.set(key, work);
  try {
    return await work;
  } finally {
    if (inflightPreviews.get(key) === work) inflightPreviews.delete(key);
  }
}

async function commitTabGroups(windowId, groups, { notify: doNotify = true, surfaceEmptyError = true, surfaceStatus = true, pinToActiveLens = true } = {}) {
  // Re-validate against live tab state: between preview and apply a tab may have
  // been closed, pinned, manually grouped, or navigated off http(s). Only group
  // ids that are still groupable right now.
  const groupableIds = new Set((await collectGroupableTabs(windowId)).map((tab) => tab.id));
  const normalized = (Array.isArray(groups) ? groups : [])
    .filter((group) => isRecord(group) && typeof group.topic === "string" && Array.isArray(group.tabs))
    .map((group) => ({
      topic: group.topic,
      color: group.color,
      tabs: group.tabs.filter((tab) => isRecord(tab) && typeof tab.id === "number" && groupableIds.has(tab.id)),
    }))
    .filter((group) => group.tabs.length > 0);
  if (normalized.length === 0) {
    const result = { ok: false, error: "no_groups", message: "Those tabs are no longer available to group." };
    // The cached proposal no longer matches any groupable tab, so it must not be
    // offered again when the popup reopens.
    if (typeof windowId === "number") {
      lastProposalByWindow.delete(windowId);
      bumpProposalGen(windowId);
    }
    // In silent auto mode an empty re-validation usually means the tabs were
    // already grouped (the desired end state) — not a user-facing failure.
    if (surfaceEmptyError && surfaceStatus) {
      await setLastError(result.error, result.message);
    }
    return result;
  }

  const outcome = await applyTabGrouping(normalized, windowId, { groupableOnly: true });
  const ok = outcome.failures.length === 0;
  let pinFailed = false;
  if (outcome.applied.length > 0) {
    // Even on a partial failure the applied groups exist: pin them to the
    // active lens and drop the cached proposal, which no longer matches the
    // window's live tabs. Pinning is a best-effort follow-up — a storage failure
    // there must not turn an applied grouping into a rejected request.
    if (pinToActiveLens) {
      try {
        await pinTopicsToActiveFocus(outcome.applied);
      } catch (error) {
        pinFailed = true;
        console.error("Pinning AI topics to the active lens failed:", error);
      }
    }
    if (typeof windowId === "number") {
      lastProposalByWindow.delete(windowId);
      // Invalidate any preview still computing so it cannot repopulate the
      // cache after these tabs were just grouped.
      bumpProposalGen(windowId);
    }
  }
  const message = ok
    ? `Created ${outcome.applied.length} group(s): ${truncateList(outcome.applied)}`
    : `Created ${outcome.applied.length}; failed: ${truncateList(outcome.failures)}`;
  const result = ok
    ? { ok, applied: outcome.applied, failures: outcome.failures, ...(pinFailed ? { pinFailed: true } : {}) }
    : { ok, error: outcome.error || "apply_failed", message, applied: outcome.applied, failures: outcome.failures, ...(pinFailed ? { pinFailed: true } : {}) };
  if (surfaceStatus) {
    if (ok) {
      await clearLastError();
    } else {
      await setLastError(result.error, result.message);
    }
    await setFocusBadge({ text: ok ? "AI" : "!", color: ok ? "#00C853" : "#FF9800", title: "AI Tab Groups" });
  }
  if (doNotify) {
    await notify({ type: "basic", title: "AI Tab Groups", message });
  }
  return result;
}

async function handleGroupApply(windowId, groups) {
  if (!(await aiGroupingEnabled())) {
    return { ok: false, error: "disabled", message: "AI tab grouping is turned off." };
  }
  return commitTabGroups(windowId, groups, { notify: true });
}

function scheduleAutoGroup(windowId) {
  if (typeof windowId !== "number" || !autoGroupEnabled) {
    return;
  }
  const existing = autoGroupDebounceTimers.get(windowId);
  if (existing) {
    clearTimeout(existing);
  }
  const id = setTimeout(() => {
    autoGroupDebounceTimers.delete(windowId);
    runAutoGroup(windowId).catch((error) => console.error("Auto-group error:", error));
  }, AUTO_GROUP_DEBOUNCE_MS);
  autoGroupDebounceTimers.set(windowId, id);
}

// Cooldown handles are retained so closing a window can cancel them instead of
// leaving one live timer per closed window keeping the event page awake.
function startAutoGroupCooldown(windowId) {
  autoGroupCooldown.add(windowId);
  clearTimeout(autoGroupCooldownTimers.get(windowId));
  autoGroupCooldownTimers.set(windowId, setTimeout(() => {
    autoGroupCooldownTimers.delete(windowId);
    autoGroupCooldown.delete(windowId);
  }, AUTO_GROUP_COOLDOWN_MS));
}

async function runAutoGroup(windowId) {
  if (typeof windowId !== "number" || !autoGroupEnabled) {
    return;
  }
  // Skip if a run is already in progress, cooling down, a manual popup preview
  // is computing, or a manual grouping transaction (Apply / Tab Search group)
  // currently holds the window's grouping lock — all would otherwise let two
  // clustering passes race over the same tabs.
  if (
    autoGroupCooldown.has(windowId) ||
    autoGroupInflight.has(windowId) ||
    inflightPreviews.has(windowId) ||
    isGroupingLocked(windowId)
  ) {
    return;
  }
  let resolveInflight;
  const inflight = new Promise((resolve) => { resolveInflight = resolve; });
  autoGroupInflight.set(windowId, inflight);
  try {
    if (!(await aiGroupingEnabled())) {
      return;
    }
    const candidates = await collectGroupableTabs(windowId);
    if (candidates.length < 2) {
      return;
    }
    startAutoGroupCooldown(windowId);
    const gen = currentProposalGen(windowId);
    const result = await computeTabGrouping(windowId, candidates);
    if (!result.ok) {
      console.warn("Auto-group skipped:", result.error, result.message);
      return;
    }
    // The clustering request can outlive the window (and the opt-in): committing
    // afterwards would group tabs in a window the user closed — or one that
    // reused the same numeric id — and would organize tabs after the user turned
    // silent grouping off.
    if (proposalGenByWindow.get(windowId) !== gen) {
      return;
    }
    if (!autoGroupEnabled || !(await aiAutoGroupEnabled()) || !(await aiGroupingEnabled())) {
      return;
    }
    // surfaceEmptyError: false — if the tabs were grouped out from under us
    // mid-compute, that's the desired end state, not a red-badge failure.
    await commitTabGroups(windowId, result.groups, { notify: false, surfaceEmptyError: false, surfaceStatus: false, pinToActiveLens: false });
  } finally {
    // Only retire our own run: a later run under a reused window id must keep
    // its single-flight guard.
    if (autoGroupInflight.get(windowId) === inflight) {
      autoGroupInflight.delete(windowId);
    }
    resolveInflight();
  }
}

// ── Tab search ─────────────────────────────────────────────
// Content scripts can't touch browser.tabs, so the search overlay (tabsearch.js)
// asks the background for the tab list and routes switch/close actions through here.

async function listTabsForSearch() {
  const currentWindow = browser.windows
    ? await browser.windows.getCurrent().catch(() => null)
    : null;
  const currentWindowId = currentWindow ? currentWindow.id : null;
  const [tabs, containers] = await Promise.all([
    browser.tabs.query({}),
    getContainers(),
  ]);
  const containersByStore = containersByCookieStore(containers);
  let groupsById = null;
  const hasGroupedTabs = tabs.some((tab) => typeof tab.groupId === "number" && tab.groupId !== -1);
  if (hasGroupedTabs && browser.tabGroups && typeof browser.tabGroups.query === "function") {
    const groups = await browser.tabGroups.query({}).catch(() => []);
    groupsById = new Map(groups.map((group) => [group.id, group]));
  }
  const mapped = tabs.map((tab) => {
    const group = groupsById && typeof tab.groupId === "number" && tab.groupId !== -1
      ? groupsById.get(tab.groupId)
      : null;
    const cookieStoreId = typeof tab.cookieStoreId === "string" ? tab.cookieStoreId : DEFAULT_COOKIE_STORE_ID;
    const container = !isSpecialCookieStoreId(cookieStoreId) ? containersByStore.get(cookieStoreId) : null;
    const row = {
      id: tab.id,
      windowId: tab.windowId,
      title: tab.title || tab.url || "Untitled",
      url: tab.url || "",
      favIconUrl: tab.favIconUrl || "",
      active: Boolean(tab.active),
      currentWindow: tab.windowId === currentWindowId,
      groupTitle: group && group.title ? group.title : "",
      groupColor: group && group.color ? group.color : "",
      pinned: Boolean(tab.pinned),
      grouped: typeof tab.groupId === "number" && tab.groupId !== -1,
      groupId: typeof tab.groupId === "number" ? tab.groupId : -1,
      cookieStoreId,
    };
    if (container) {
      row.containerName = container.name;
      row.containerColor = container.color;
    }
    return row;
  });
  // Stable sort keeps native tab order within a window; current window floats first.
  mapped.sort((a, b) => {
    if (a.currentWindow !== b.currentWindow) return a.currentWindow ? -1 : 1;
    return 0;
  });
  return mapped;
}

async function activateTabFromSearch(tabId, windowId) {
  if (typeof tabId !== "number") return { ok: false };
  if (browser.windows && typeof windowId === "number") {
    try {
      await browser.windows.update(windowId, { focused: true });
    } catch (error) {
      // Focusing the target window is part of the activation, not a nicety: a
      // "success" that leaves the user in the previous window is a lie, and the
      // overlay would close on it.
      return { ok: false, error: "window_focus_failed" };
    }
  }
  try {
    await browser.tabs.update(tabId, { active: true });
  } catch (error) {
    // The tab was closed between listing and activation; return a structured
    // failure instead of rejecting the message so the overlay can react.
    return { ok: false, error: "tab_not_found" };
  }
  return { ok: true };
}

// Bulk actions report which ids really failed instead of returning a plain
// refreshed list, which the overlay reads as unqualified success.
function bulkTabFailure(error, message, failed, list) {
  return { ok: false, error, message, failed, list };
}

async function closeTabFromSearch(tabId) {
  if (typeof tabId === "number") {
    try {
      await browser.tabs.remove(tabId);
    } catch (error) {
      return bulkTabFailure("close_failed", "Could not close that tab.", [tabId], await listTabsForSearch());
    }
  }
  return listTabsForSearch();
}

function sessionSummary(session) {
  if (!isRecord(session)) {
    return null;
  }
  const item = isRecord(session.tab) ? session.tab : isRecord(session.window) ? session.window : null;
  const sessionId = item && typeof item.sessionId === "string" ? item.sessionId : "";
  if (!item || !sessionId) {
    return null;
  }
  const isWindow = isRecord(session.window);
  const title = typeof item.title === "string" ? item.title : "";
  const url = typeof item.url === "string" ? item.url : "";
  const favIconUrl = typeof item.favIconUrl === "string" ? item.favIconUrl : "";
  const tabCount = isWindow && Array.isArray(item.tabs) ? item.tabs.length : 0;
  return {
    sessionId,
    kind: isWindow ? "closed-window" : "closed-tab",
    title,
    url,
    favIconUrl,
    tabCount,
    closedAt: typeof session.lastModified === "number" ? session.lastModified : 0,
  };
}

async function recentlyClosedFromSearch() {
  if (!browser.sessions || typeof browser.sessions.getRecentlyClosed !== "function") {
    return { ok: false, error: "sessions_unavailable", sessions: [] };
  }
  try {
    const sessions = await browser.sessions.getRecentlyClosed({ maxResults: 10 });
    return {
      ok: true,
      sessions: (Array.isArray(sessions) ? sessions : []).map(sessionSummary).filter(Boolean),
    };
  } catch (error) {
    return { ok: false, error: "recently_closed_failed", sessions: [] };
  }
}

async function enableRecentlyClosedFromSearch() {
  if (!browser.permissions || typeof browser.permissions.request !== "function") {
    return { ok: false, error: "sessions_unavailable", sessions: [] };
  }
  try {
    const granted = await browser.permissions.request({ permissions: ["sessions"] });
    if (!granted) {
      return { ok: false, error: "sessions_denied", sessions: [] };
    }
    return recentlyClosedFromSearch();
  } catch (error) {
    return { ok: false, error: "sessions_denied", sessions: [] };
  }
}

async function restoreSessionFromSearch(sessionId) {
  if (typeof sessionId !== "string" || sessionId.length === 0 ||
      !browser.sessions || typeof browser.sessions.restore !== "function") {
    return { ok: false, error: "restore_failed", list: await listTabsForSearch() };
  }
  try {
    await browser.sessions.restore(sessionId);
    return { ok: true, list: await listTabsForSearch() };
  } catch (error) {
    return { ok: false, error: "restore_failed", list: await listTabsForSearch() };
  }
}

// Collapse near-duplicate history URLs (scheme, www., trailing slash, and
// tracking/session params) so "https://youtube.com/", "http://youtube.com/",
// and "...?themeRefresh=1" don't each take a row.
const HISTORY_NOISE_PARAMS = new Set([
  "sei", "themerefresh", "gs_lcrp", "ved", "ei", "sca_esv", "source", "sourceid",
  "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "fbclid", "gclid",
]);

function normalizeHistoryUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    // Keep the port: localhost:3000 and localhost:4000 are different sites. Only
    // the host is case-insensitive — paths and query values are not, so folding
    // the whole URL would merge /Docs into /docs.
    const host = url.host.toLowerCase().replace(/^www\./, "");
    for (const key of [...url.searchParams.keys()]) {
      if (HISTORY_NOISE_PARAMS.has(key.toLowerCase())) url.searchParams.delete(key);
    }
    const search = url.searchParams.toString();
    const path = url.pathname.replace(/\/+$/, "");
    return `${host}${path}${search ? `?${search}` : ""}`;
  } catch (error) {
    return rawUrl;
  }
}

async function searchHistoryFromSearch(query) {
  if (typeof query !== "string" || query.trim() === "") return { ok: false, results: [] };
  if (!browser.history || typeof browser.history.search !== "function") return { ok: false, results: [] };
  try {
    const items = await browser.history.search({ text: query, maxResults: 20, startTime: 0 });
    const byKey = new Map();
    for (const item of Array.isArray(items) ? items : []) {
      const url = item && typeof item.url === "string" ? item.url : "";
      if (!url) continue;
      const title = item.title && item.title.trim() ? item.title.trim() : "";
      const key = normalizeHistoryUrl(url);
      const existing = byKey.get(key);
      // Prefer an entry with a real title, then the shorter (canonical) url.
      if (
        !existing ||
        (!existing.title && title) ||
        (Boolean(existing.title) === Boolean(title) && url.length < existing.url.length)
      ) {
        byKey.set(key, { title, url });
      }
    }
    // title left empty when history has no real title -> the client renders one line.
    return { ok: true, results: [...byKey.values()] };
  } catch (error) {
    return { ok: false, results: [] };
  }
}

async function webSearchFromSearch(query) {
  if (typeof query !== "string" || query.trim() === "") return { ok: false };
  if (!browser.search || typeof browser.search.query !== "function") return { ok: false };
  try {
    await browser.search.query({ text: query, disposition: "NEW_TAB" });
    return { ok: true };
  } catch (error) {
    return { ok: false };
  }
}

// A brand-new/empty tab worth replacing instead of stacking another tab on top.
function isBlankTab(tab) {
  return tab && (typeof tab.url !== "string" || tab.url === "" || /^(about:blank|about:newtab|about:home)(?:[?#]|$)/.test(tab.url));
}

async function openUrlFromSearch(url) {
  if (typeof url !== "string" || !url) return { ok: false };
  if (!browser.tabs || typeof browser.tabs.create !== "function") return { ok: false };
  try {
    // Reuse the current tab when it's blank (about:blank/newtab/home) so we don't
    // leave an empty tab behind; otherwise open alongside in a new tab.
    if (typeof browser.tabs.query === "function" && typeof browser.tabs.update === "function") {
      const [active] = await browser.tabs.query({ active: true, currentWindow: true });
      if (isBlankTab(active)) {
        try {
          await browser.tabs.update(active.id, { url });
          return { ok: true };
        } catch (error) {
          // Some pages refuse an in-place navigation; fall through and open a
          // fresh tab rather than failing the whole action.
        }
      }
    }
    await browser.tabs.create({ url, active: true });
    return { ok: true };
  } catch (error) {
    return { ok: false };
  }
}

function validTabIds(tabIds) {
  return Array.isArray(tabIds) ? tabIds.filter((id) => typeof id === "number") : [];
}

async function closeManyTabsFromSearch(tabIds) {
  const validIds = validTabIds(tabIds);
  const failed = [];
  if (validIds.length > 0) {
    try {
      await browser.tabs.remove(validIds);
    } catch (error) {
      // The batch call is all-or-nothing, so retry per tab to learn which ids
      // really could not be closed.
      for (const id of validIds) {
        try {
          await browser.tabs.remove(id);
        } catch (perTabError) {
          failed.push(id);
        }
      }
    }
  }
  const list = await listTabsForSearch();
  return failed.length > 0
    ? bulkTabFailure("close_failed", "Could not close some tabs.", failed, list)
    : list;
}

async function groupTabsFromSearch(tabIds, title, windowId, groupId) {
  const validIds = validTabIds(tabIds);
  if (validIds.length === 0) {
    return { ok: false, error: "no_tabs", message: "No tabs to group.", list: await listTabsForSearch() };
  }
  // Drag-onto-section: add tabs to an existing group by id — no title needed,
  // and the group's existing title/color are preserved.
  if (typeof groupId === "number") {
    // Resolve the group's window so this shares the same per-window transaction
    // boundary as AI / manual title grouping / bus createTabGroup. A bare
    // tabs.group() here could interleave with an in-flight grouping pass and
    // yield nondeterministic final membership.
    let lockWindowId = typeof windowId === "number" ? windowId : null;
    if (lockWindowId === null && browser.tabGroups && typeof browser.tabGroups.get === "function") {
      const info = await browser.tabGroups.get(groupId).catch(() => null);
      if (info && typeof info.windowId === "number") {
        lockWindowId = info.windowId;
      }
    }
    return withGroupingLock(lockWindowId, async () => {
      // Re-validate inside the lock: the group may have been dissolved by a
      // concurrent ungroup/close between the drag and acquiring the lock.
      if (browser.tabGroups && typeof browser.tabGroups.get === "function") {
        const info = await browser.tabGroups.get(groupId).catch(() => null);
        if (!info) {
          return { ok: false, error: "group_failed", message: "Could not add tabs to the group.", list: await listTabsForSearch() };
        }
      }
      try {
        await browser.tabs.group({ groupId, tabIds: validIds });
      } catch (error) {
        return { ok: false, error: "group_failed", message: "Could not add tabs to the group.", list: await listTabsForSearch() };
      }
      return { ok: true, list: await listTabsForSearch() };
    });
  }
  const trimmed = typeof title === "string" ? title.trim() : "";
  if (trimmed === "") {
    return { ok: false, error: "no_title", message: "Enter a group name." };
  }
  let existingGroupCount = 0;
  if (browser.tabGroups && typeof browser.tabGroups.query === "function") {
    const query = typeof windowId === "number" ? { windowId } : {};
    const existing = await browser.tabGroups.query(query).catch(() => []);
    existingGroupCount = Array.isArray(existing) ? existing.length : 0;
  }
  const group = {
    topic: trimmed,
    color: TAB_GROUP_COLORS[existingGroupCount % TAB_GROUP_COLORS.length] || TAB_GROUP_COLORS[0],
    tabs: validIds.map((id) => ({ id })),
  };
  const outcome = await applyTabGrouping([group], windowId);
  const ok = outcome.failures.length === 0;
  const result = { ok, list: await listTabsForSearch() };
  if (!ok) {
    result.error = "group_failed";
    result.message = "Could not group some tabs.";
  }
  return result;
}

async function ungroupTabsFromSearch(tabIds) {
  const validIds = validTabIds(tabIds);
  const failed = [];
  if (validIds.length > 0 && browser.tabs && typeof browser.tabs.ungroup === "function") {
    try {
      await browser.tabs.ungroup(validIds);
    } catch (error) {
      failed.push(...validIds);
    }
  }
  const list = await listTabsForSearch();
  return failed.length > 0
    ? bulkTabFailure("ungroup_failed", "Could not ungroup some tabs.", failed, list)
    : list;
}

async function moveTabsToNewWindow(tabIds) {
  const validIds = validTabIds(tabIds);
  if (validIds.length < 1) {
    return listTabsForSearch();
  }
  const moved = [];
  const failed = [];
  let win;
  try {
    win = await browser.windows.create({ tabId: validIds[0] });
    moved.push(validIds[0]);
  } catch (error) {
    failed.push(...validIds);
  }
  if (failed.length === 0 && validIds.length > 1) {
    try {
      if (!win || typeof win.id !== "number") throw new Error("new window unavailable");
      await browser.tabs.move(validIds.slice(1), { windowId: win.id, index: -1 });
      moved.push(...validIds.slice(1));
    } catch (error) {
      failed.push(...validIds.slice(1));
    }
  }
  const list = await listTabsForSearch();
  if (failed.length > 0) {
    return {
      ok: false,
      error: "move_failed",
      message: moved.length > 0 ? "Moved some tabs, but could not move all of them." : "Could not move tabs to a new window.",
      moved,
      failed,
      list,
    };
  }
  return list;
}

async function moveTabsToContainerFromSearch(tabIds, cookieStoreId) {
  const validIds = validTabIds(tabIds);
  const targetCookieStoreId = typeof cookieStoreId === "string" ? cookieStoreId : "";
  if (validIds.length < 1 || !targetCookieStoreId) {
    return listTabsForSearch();
  }
  const containers = await getContainers();
  const validTarget = targetCookieStoreId === DEFAULT_COOKIE_STORE_ID ||
    containers.some((container) => container.cookieStoreId === targetCookieStoreId);
  if (!validTarget) {
    return listTabsForSearch();
  }

  const wanted = new Set(validIds);
  const tabs = (await browser.tabs.query({}))
    .filter((tab) =>
      wanted.has(tab.id) &&
      typeof tab.url === "string" &&
      GROUPABLE_URL.test(tab.url) &&
      typeof tab.windowId === "number"
    )
    .sort((a, b) => (a.windowId - b.windowId) || ((a.index || 0) - (b.index || 0)));
  const activeSourceWindows = new Set(tabs.filter((tab) => tab.active === true).map((tab) => tab.windowId));
  const failed = [];
  const cleanupPending = [];
  for (const tab of tabs) {
    const createProperties = {
      url: tab.url,
      windowId: tab.windowId,
      pinned: Boolean(tab.pinned),
      // Removing the source tab would otherwise hand focus to an unrelated tab,
      // stranding the user away from the page they just moved. Only one
      // replacement per window may claim focus.
      active: tab.active === true && activeSourceWindows.has(tab.windowId),
      cookieStoreId: targetCookieStoreId,
    };
    if (createProperties.active) {
      activeSourceWindows.delete(tab.windowId);
    }
    if (typeof tab.index === "number") {
      createProperties.index = tab.index + 1;
    }
    let replacement;
    try {
      replacement = await browser.tabs.create(createProperties);
      await browser.tabs.remove(tab.id);
    } catch (error) {
      failed.push(tab.id);
      if (replacement && typeof replacement.id === "number") {
        try {
          await browser.tabs.remove(replacement.id);
        } catch (cleanupError) {
          // Both removals failed: name the orphan in the result so the caller can
          // see (and the user can close) the duplicate we could not retract.
          cleanupPending.push(replacement.id);
          console.error("Container move left an orphan replacement tab:", replacement.id, cleanupError);
        }
      }
    }
  }
  const list = await listTabsForSearch();
  if (failed.length > 0) {
    return {
      ok: false,
      error: "container_move_failed",
      message: "Could not move some tabs to that container.",
      failed,
      ...(cleanupPending.length > 0 ? { cleanupPending } : {}),
      list,
    };
  }
  return list;
}

async function moveTabsFromSearch(tabIds, windowId, anchorId, placeAfter, groupId) {
  const validIds = validTabIds(tabIds);
  if (validIds.length < 1 || typeof windowId !== "number") {
    return listTabsForSearch();
  }
  // The whole live-query/move/membership sequence shares the per-window grouping
  // transaction with AI apply, manual grouping, and drag-to-group; without it a
  // concurrent pass can interleave and leave tabs in an unintended group.
  return withGroupingLock(windowId, async () => {
    let moveCompleted = false;
    try {
      const winTabs = (await browser.tabs.query({ windowId }))
        .slice()
        .sort((a, b) => (a.index || 0) - (b.index || 0));
      // Firefox tab groups are window-scoped, and a marked selection may span
      // windows: moving those tabs here would relocate them across windows and
      // then fail the group step. Reject instead of half-applying.
      const windowTabIds = new Set(winTabs.map((tab) => tab.id));
      const outsiders = validIds.filter((id) => !windowTabIds.has(id));
      if (outsiders.length > 0) {
        return bulkTabFailure(
          "mixed_windows",
          "Drag only works within one window.",
          outsiders,
          await listTabsForSearch(),
        );
      }
      const moveSet = new Set(validIds);
      let anchorIdx = winTabs.findIndex((tab) => tab.id === anchorId);
      if (anchorIdx === -1) anchorIdx = winTabs.length - 1;
      let target = placeAfter ? anchorIdx + 1 : anchorIdx;
      // Discount moved tabs already positioned before the target slot so the tab
      // lands exactly where it was dropped (the classic reorder off-by-one).
      const movedBefore = winTabs.slice(0, target).filter((tab) => moveSet.has(tab.id)).length;
      target = Math.max(0, target - movedBefore);
      await browser.tabs.move(validIds, { windowId, index: target });
      moveCompleted = true;
      // Group membership follows the drop position: join the target group, or drop
      // out of any group when the position isn't inside one.
      if (typeof groupId === "number" && groupId !== -1) {
        await browser.tabs.group({ groupId, tabIds: validIds });
      } else if (typeof browser.tabs.ungroup === "function") {
        await browser.tabs.ungroup(validIds);
      }
    } catch (error) {
      const list = await listTabsForSearch();
      if (moveCompleted) {
        return {
          ok: false,
          error: "membership_failed",
          message: "Tabs moved, but their group could not be updated.",
          failed: validIds,
          list,
        };
      }
      return {
        ok: false,
        error: "move_failed",
        message: "Could not move tabs.",
        failed: validIds,
        list,
      };
    }
    return listTabsForSearch();
  });
}

async function setTabsPinnedFromSearch(tabIds, pinned) {
  const validIds = validTabIds(tabIds);
  const failed = [];
  await Promise.all(validIds.map(async (id) => {
    try {
      await browser.tabs.update(id, { pinned: Boolean(pinned) });
    } catch (error) {
      failed.push(id);
    }
  }));
  const list = await listTabsForSearch();
  return failed.length > 0
    ? bulkTabFailure("pin_failed", pinned ? "Could not pin some tabs." : "Could not unpin some tabs.", failed, list)
    : list;
}

async function discardTabsFromSearch(tabIds) {
  const validIds = validTabIds(tabIds);
  const failed = [];
  if (browser.tabs && typeof browser.tabs.discard === "function") {
    await Promise.all(validIds.map(async (id) => {
      try {
        await browser.tabs.discard(id);
      } catch (error) {
        failed.push(id);
      }
    }));
  }
  const list = await listTabsForSearch();
  return failed.length > 0
    ? bulkTabFailure("discard_failed", "Could not discard some tabs.", failed, list)
    : list;
}

async function tabsearchAiPreview(windowId, tabIds) {
  if (!(await aiGroupingEnabled())) {
    return { ok: false, error: "disabled", message: "AI tab grouping is turned off." };
  }
  let candidates;
  const validIds = validTabIds(tabIds);
  if (validIds.length > 0) {
    const wanted = new Set(validIds);
    const tabs = await browser.tabs.query({});
    candidates = tabs.filter((tab) =>
      wanted.has(tab.id) &&
      (typeof windowId !== "number" || tab.windowId === windowId) &&
      !tab.pinned &&
      isUngroupedTab(tab) &&
      typeof tab.url === "string" &&
      GROUPABLE_URL.test(tab.url)
    );
  } else {
    candidates = await collectGroupableTabs(windowId);
  }
  const result = await computeTabGrouping(windowId, candidates);
  if (!result.ok) {
    await setLastError(result.error, result.message);
    return result;
  }
  await clearLastError();
  return {
    ok: true,
    groups: result.groups.map((group) => ({
      topic: group.topic,
      color: group.color,
      tabs: group.tabs.map((tab) => ({ id: tab.id, title: tab.title })),
    })),
  };
}

const TAB_SEARCH_HOST_URL = browser.runtime.getURL("tabsearch.html?tabsearchOpen=1");

function isNewTabPage(tab) {
  return tab && typeof tab.url === "string" && /^(about:newtab|about:home)(?:[?#]|$)/.test(tab.url);
}

async function openStandaloneTabSearch() {
  await browser.tabs.create({ url: TAB_SEARCH_HOST_URL, active: true });
  return { ok: true };
}

async function openTabSearchOverlay() {
  const [active] = await browser.tabs.query({ active: true, currentWindow: true });
  if (!active || typeof active.id !== "number") {
    return { ok: false, error: "no_active_tab" };
  }
  try {
    await browser.tabs.sendMessage(active.id, { type: "tabsearch-open" });
    return { ok: true };
  } catch (error) {
    if (isNewTabPage(active)) {
      // Navigating the new-tab page in place (tabs.update) leaves keyboard focus
      // stuck in the address bar (Firefox bug 1411465 / 1415860), so typed text
      // lands in the URL bar. Opening a *fresh* tab instead lands focus in the
      // content area like a link click; then discard the blank new-tab.
      await openStandaloneTabSearch();
      let cleanupPending = false;
      try {
        await browser.tabs.remove(active.id);
      } catch (removeError) {
        await Promise.resolve();
        try {
          await browser.tabs.remove(active.id);
        } catch (retryError) {
          // The extension tab opened, so the command succeeded — but say so
          // instead of hiding the blank tab we could not close.
          cleanupPending = true;
          console.error("Tab Search left the original blank tab open:", active.id, retryError);
        }
      }
      return cleanupPending ? { ok: true, cleanupPending: true } : { ok: true };
    }
    // No content script on this page (e.g. about:, addons, PDF viewer). Keep
    // the original page intact and open the extension-hosted search page in a
    // fresh tab instead.
    try {
      return await openStandaloneTabSearch();
    } catch (error) {
      console.error("Opening standalone Tab Search failed:", error);
      await notify({
        type: "basic",
        title: "Tab Search",
        message: "Tab Search could not open a new tab.",
      });
      return { ok: false, error: "open_failed" };
    }
  }
}

async function handleLensCommand(command) {
  const lensSlot = /^activate-lens-([1-9])$/.exec(command);
  if (lensSlot) {
    const lenses = await getLenses();
    const lens = lenses[Number(lensSlot[1]) - 1];
    if (lens) {
      await activateView({ kind: "lens", lensId: lens.id }, { trigger: "manual" });
    }
    return true;
  }

  if (command === "show-all-groups") {
    await activateView({ kind: "all" }, { trigger: "manual" });
    return true;
  }

  if (command === "cycle-lens-next" || command === "cycle-lens-prev") {
    const lenses = await getLenses();
    const ring = [{ kind: "all" }, ...lenses.map((lens) => ({ kind: "lens", lensId: lens.id }))];
    const active = await getActiveView();
    if (ring.length === 1 && viewKey(active) === "all") {
      return true;
    }
    const currentIndex = ring.findIndex((view) => viewKey(view) === viewKey(active));
    const startIndex = currentIndex === -1 ? 0 : currentIndex;
    const step = command === "cycle-lens-next" ? 1 : -1;
    await activateView(ring[(startIndex + step + ring.length) % ring.length], { trigger: "manual" });
    return true;
  }

  return false;
}

async function handleCommand(command) {
  if (command === "search-tabs") {
    await openTabSearchOverlay();
    return;
  }
  await enqueueFocusWork(() => handleLensCommand(command));
}

if (browser.commands && browser.commands.onCommand) {
  browser.commands.onCommand.addListener((command) => {
    handleCommand(command).catch(console.error);
  });
}

// One logical tab-search shortcut lives in two stores: storage.local
// tabSearchShortcut (in-page trigger) and the search-tabs command (privileged
// pages). Options writes both; every other writer (settings import, Sync pull,
// about:addons remap) touches one, so reconcile the other here.
const IS_MAC = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform || navigator.userAgent || "");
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
const COMMAND_TOKEN_KEYS = Object.freeze(Object.fromEntries(Object.entries(COMMAND_KEY_MAP).map(([key, token]) => [token, key])));

// Mirrors options.js shortcutToCommandFormat.
function shortcutToCommandFormat(combo, isMac) {
  if (!combo || typeof combo.key !== "string" || combo.key.length === 0) return null;
  const rawKey = combo.key;
  const isFunctionKey = /^F([1-9]|1[0-2])$/.test(rawKey);
  let mappedKey = null;
  if (isFunctionKey) {
    mappedKey = rawKey;
  } else if (rawKey.length === 1 && /[a-z0-9]/i.test(rawKey)) {
    mappedKey = rawKey.toUpperCase();
  } else if (Object.hasOwn(COMMAND_KEY_MAP, rawKey)) {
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

// Inverse of shortcutToCommandFormat; null for shortcuts the in-page trigger
// cannot represent.
function commandFormatToShortcut(format, isMac) {
  const tokens = format.split("+");
  const rawKey = tokens.pop();
  const combo = { ctrl: false, alt: false, shift: false, meta: false, key: "" };
  for (const token of tokens) {
    if (token === "Ctrl") combo[isMac ? "meta" : "ctrl"] = true;
    else if (token === "MacCtrl") combo.ctrl = true;
    else if (token === "Command") combo.meta = true;
    else if (token === "Alt") combo.alt = true;
    else if (token === "Shift") combo.shift = true;
    else return null;
  }
  if (/^[A-Z0-9]$/.test(rawKey)) combo.key = rawKey.toLowerCase();
  // about:addons also accepts F13-F19 (ShortcutUtils.validate), API writes only F1-F12.
  else if (/^F([1-9]|1[0-9])$/.test(rawKey)) combo.key = rawKey;
  else if (Object.hasOwn(COMMAND_TOKEN_KEYS, rawKey)) combo.key = COMMAND_TOKEN_KEYS[rawKey];
  else return null;
  return combo;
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

function findCommandConflict(commands, format) {
  const wanted = canonicalCommandShortcut(format, IS_MAC);
  return commands.find((command) => command.name !== "search-tabs" && canonicalCommandShortcut(command.shortcut, IS_MAC) === wanted) || null;
}

// Every search-tabs write (Options, import, Sync, about:addons mirror) runs in
// this queue. Transitions the queue wrote are remembered so their onChanged
// echoes are not mistaken for about:addons remaps; records expire in case an
// echo never arrives.
let searchTabsShortcutQueue = Promise.resolve();
const OWN_COMMAND_WRITE_TTL_MS = 5000;
const ownSearchTabsCommandWrites = [];

function enqueueSearchTabsShortcut(task) {
  searchTabsShortcutQueue = searchTabsShortcutQueue.then(task, task);
  return searchTabsShortcutQueue;
}

async function writeSearchTabsCommand(from, to) {
  const record = { from, to, expires: Date.now() + OWN_COMMAND_WRITE_TTL_MS };
  ownSearchTabsCommandWrites.push(record);
  try {
    await browser.commands.update({ name: "search-tabs", shortcut: to });
  } catch (error) {
    ownSearchTabsCommandWrites.splice(ownSearchTabsCommandWrites.indexOf(record), 1);
    throw error;
  }
}

function consumeOwnSearchTabsCommandWrite(from, to) {
  const now = Date.now();
  for (let i = ownSearchTabsCommandWrites.length - 1; i >= 0; i -= 1) {
    if (ownSearchTabsCommandWrites[i].expires < now) ownSearchTabsCommandWrites.splice(i, 1);
  }
  const index = ownSearchTabsCommandWrites.findIndex((record) => record.from === from && record.to === to);
  if (index === -1) return false;
  ownSearchTabsCommandWrites.splice(index, 1);
  return true;
}

// Puts search-tabs on the combo's binding. Returns { ok } or { ok:false, error,
// command?, message? } plus the binding it replaced, for rollback.
async function applySearchTabsCombo(shortcut) {
  const format = shortcutToCommandFormat(shortcut, IS_MAC);
  // F13-F19 (about:addons only) and other in-page-only combos stay in-page;
  // Options reports the split.
  if (!format) return { ok: true, previous: null };
  const commands = await browser.commands.getAll();
  const current = commands.find((command) => command.name === "search-tabs");
  const previous = current ? current.shortcut || "" : "";
  if (canonicalCommandShortcut(previous, IS_MAC) === canonicalCommandShortcut(format, IS_MAC)) return { ok: true, previous: null };
  const conflict = findCommandConflict(commands, format);
  if (conflict) {
    // Firefox accepts duplicate bindings; keep the other command.
    console.warn(`search-tabs shortcut ${format} is already used by ${conflict.name}; command not updated`);
    return { ok: false, error: "duplicate", command: conflict.name };
  }
  try {
    await writeSearchTabsCommand(previous, format);
  } catch (error) {
    return { ok: false, error: "command", message: error && error.message ? error.message : "" };
  }
  return { ok: true, previous, format };
}

// null is the Options Clear state, which pairs with the manifest default
// command. resetCommand emits no onChanged event.
async function resetSearchTabsCommand() {
  const commands = await browser.commands.getAll();
  const conflict = findCommandConflict(commands, shortcutToCommandFormat(DEFAULT_TAB_SEARCH_SHORTCUT, IS_MAC));
  if (conflict) {
    console.warn(`search-tabs default shortcut is used by ${conflict.name}; command not reset`);
    return { ok: false, error: "duplicate", command: conflict.name };
  }
  try {
    await browser.commands.reset("search-tabs");
  } catch (error) {
    return { ok: false, error: "command", message: error && error.message ? error.message : "" };
  }
  return { ok: true };
}

// Applies an imported or synced tabSearchShortcut to the search-tabs command.
async function syncSearchTabsCommand(shortcut) {
  if (shortcut === null) await resetSearchTabsCommand();
  else await applySearchTabsCombo(shortcut);
}

// Options' Search tabs recorder and Clear. The in-page binding is the one
// users see first, so a failed storage write leaves both stores unchanged.
async function setTabSearchShortcut(value) {
  const shortcut = normalizeTabSearchShortcut(value);
  const hasCommands = Boolean(browser.commands && typeof browser.commands.update === "function");
  if (shortcut === null) {
    try {
      await browser.storage.local.set({ tabSearchShortcut: null });
    } catch (error) {
      console.error("Tab search shortcut disable failed:", error);
      return { ok: false, error: "storage" };
    }
    if (!hasCommands) return { ok: true };
    const reset = await resetSearchTabsCommand();
    return reset.ok ? { ok: true } : { ok: true, commandError: reset.error, command: reset.command };
  }
  const applied = hasCommands ? await applySearchTabsCombo(shortcut) : { ok: true, previous: null };
  if (!applied.ok) return applied;
  try {
    await browser.storage.local.set({ tabSearchShortcut: shortcut });
  } catch (error) {
    console.error("Tab search shortcut save failed:", error);
    if (applied.previous !== null) {
      try {
        await writeSearchTabsCommand(applied.format, applied.previous);
      } catch (rollbackError) {
        console.error("search-tabs command rollback failed:", rollbackError);
      }
    }
    return { ok: false, error: "storage" };
  }
  return { ok: true };
}

// Mirrors an about:addons remap into the in-page trigger. An unbound command
// ("") has no storage form: it leaves the in-page trigger as it is.
async function persistRemappedSearchTabsCommand(format) {
  if (!format) return;
  const next = commandFormatToShortcut(format, IS_MAC);
  if (!next) return;
  const stored = await browser.storage.local.get("tabSearchShortcut");
  const current = "tabSearchShortcut" in stored ? normalizeTabSearchShortcut(stored.tabSearchShortcut) : { ...DEFAULT_TAB_SEARCH_SHORTCUT };
  if (current !== null && Object.keys(next).every((key) => current[key] === next[key])) return;
  await browser.storage.local.set({ tabSearchShortcut: next });
}

if (browser.commands && browser.commands.onChanged) {
  browser.commands.onChanged.addListener(({ name, oldShortcut, newShortcut }) => {
    if (name !== "search-tabs") return;
    // Match echoes at delivery: a long queued task must not age a timely echo
    // past its expiry.
    if (consumeOwnSearchTabsCommandWrite(oldShortcut || "", newShortcut || "")) return;
    enqueueSearchTabsShortcut(() => persistRemappedSearchTabsCommand(newShortcut || ""))
      .catch((error) => console.error("search-tabs remap persist failed:", error));
  });
}

// First run: a fresh install has zero lenses, so nothing happens until the user
// discovers the popup and hand-builds one. Offer to turn the tab groups they
// already have into their first lens instead.
const ONBOARDING_SEEN_KEY = "onboardingSeen";

async function openOnboardingOnce() {
  const stored = await browser.storage.local.get(ONBOARDING_SEEN_KEY);
  if (stored[ONBOARDING_SEEN_KEY] === true) {
    return false;
  }
  // Mark before opening: if tabs.create fails (or the event page dies mid-flight)
  // a retry on the next wake must not reopen the welcome tab forever.
  await browser.storage.local.set({ [ONBOARDING_SEEN_KEY]: true });
  try {
    await browser.tabs.create({ url: browser.runtime.getURL("onboarding.html"), active: true });
    return true;
  } catch (error) {
    console.error("Opening the welcome page failed:", error);
    return false;
  }
}

if (browser.runtime.onInstalled && browser.runtime.onInstalled.addListener) {
  browser.runtime.onInstalled.addListener((details) => {
    // Only a genuine install: an update must never hijack a tab.
    if (!details || details.reason !== "install") {
      return;
    }
    openOnboardingOnce().catch((error) => console.error("Onboarding failed:", error));
  });
}

browser.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "reconnect") {
    connect();
  } else if (alarm.name === SCHEDULE_ALARM_NAME) {
    enqueueFocusWork(() => handleScheduleTick()).catch((error) => console.error("Schedule activation error:", error));
  } else if (alarm.name === TIMED_SESSION_ALARM) {
    return enqueueFocusWork(() => restoreTimedAlarm()).catch((error) => console.error("Timed activation error:", error));
  }
});

start();
