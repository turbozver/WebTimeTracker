const SESSIONS_KEY = "webTimeTrackerSessions";
const SETTINGS_KEY = "webTimeTrackerSettings";
const SCHEMA_VERSION_KEY = "webTimeTrackerSchemaVersion";
const CHECKPOINT_KEY = "webTimeTrackerLastTick";
const SCHEMA_VERSION = 3;
const MAX_SESSIONS = 150000;
const MIN_SESSION_MS = 500;
const MERGE_GAP_SECONDS = 2;

let lastTick = 0;
let focusedWindowId = null;
let idleState = "active";
let initialized = false;
let initPromise = null;
let flushPromise = null;
let sessionCache = null;
let sessionCachePromise = null;
const tabMeta = new Map();
const tabPageCache = new Map();

chrome.runtime.onInstalled.addListener(() => init({ resetCheckpoint: true }));
chrome.runtime.onStartup.addListener(() => init({ resetCheckpoint: true }));
chrome.tabs.onActivated.addListener(() => flushOpenTabs());
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (!changeInfo.url || !isTrackable(tab.url)) return;

    const page = parseUrl(tab.url).page;
    const previousPage = tabPageCache.get(tabId);
    tabPageCache.set(tabId, page);
    if (!previousPage || previousPage !== page) flushOpenTabs();
});
chrome.tabs.onRemoved.addListener((tabId) => {
    tabMeta.delete(tabId);
    tabPageCache.delete(tabId);
    flushOpenTabs();
});
chrome.windows.onFocusChanged.addListener((windowId) => {
    focusedWindowId = windowId === chrome.windows.WINDOW_ID_NONE ? null : windowId;
    flushOpenTabs();
});
chrome.idle.onStateChanged.addListener((state) => {
    idleState = state;
    flushOpenTabs();
});
chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === "webTimeTrackerFlush") flushOpenTabs();
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === "wtt_get_state") {
        getState(message.knownRevision).then(sendResponse);
        return true;
    }

    if (message?.type === "wtt_save_settings") {
        chrome.storage.local.set({ [SETTINGS_KEY]: normalizeSettings(message.settings) }, () => {
            sendResponse({ ok: true });
        });
        return true;
    }

    if (message?.type === "wtt_import") {
        importData(message.payload).then(sendResponse);
        return true;
    }

    if (message?.type === "wtt_clear") {
        lastTick = Date.now();
        setSessionCache([]);
        chrome.storage.local.set({
            [SESSIONS_KEY]: [],
            [SCHEMA_VERSION_KEY]: SCHEMA_VERSION,
            [CHECKPOINT_KEY]: lastTick
        }, () => sendResponse({ ok: true }));
        return true;
    }

    if (message?.type === "wtt_page_meta" && sender.tab?.id) {
        tabMeta.set(sender.tab.id, {
            url: message.url || sender.tab.url || "",
            youtubeChannel: String(message.youtubeChannel || "").trim(),
            updatedAt: Date.now()
        });
        sendResponse({ ok: true });
        return false;
    }

    return false;
});

function init(options = {}) {
    if (!initPromise) initPromise = doInit();
    if (options.resetCheckpoint) {
        initPromise = initPromise.then(() => saveCheckpoint(Date.now()));
    }
    return initPromise;
}

async function doInit() {
    if (initialized) return;
    initialized = true;
    const [storage] = await Promise.all([
        chrome.storage.local.get([CHECKPOINT_KEY]),
        migrateStoredSessions()
    ]);
    chrome.alarms.create("webTimeTrackerFlush", { periodInMinutes: 1 });
    chrome.idle.setDetectionInterval(60);
    try {
        const window = await chrome.windows.getLastFocused();
        focusedWindowId = window?.id ?? null;
    } catch {
        focusedWindowId = null;
    }
    const storedTick = Number(storage[CHECKPOINT_KEY]);
    const now = Date.now();
    lastTick = Number.isFinite(storedTick) && storedTick > 0 && storedTick <= now ? storedTick : now;
    await chrome.storage.local.set({ [CHECKPOINT_KEY]: lastTick });
}

function flushOpenTabs() {
    if (flushPromise) return flushPromise;
    flushPromise = doFlushOpenTabs().finally(() => {
        flushPromise = null;
    });
    return flushPromise;
}

async function doFlushOpenTabs() {
    await init();
    const now = Date.now();
    const start = lastTick || now;
    const duration = now - start;
    if (duration < MIN_SESSION_MS) return;

    const tabs = await chrome.tabs.query({});
    const sessions = tabs
        .filter((tab) => isTrackable(tab.url))
        .map((tab) => createSessionFromTab(tab, start, now))
        .filter(Boolean);

    if (sessions.length > 0) await appendSessions(sessions);
    await saveCheckpoint(now);
}

function createSessionFromTab(tab, start, end) {
    const parsed = parseUrl(tab.url);
    tabPageCache.set(tab.id, parsed.page);
    const isActive = idleState === "active" && focusedWindowId !== null && tab.active && tab.windowId === focusedWindowId;
    const meta = getTabMeta(tab);

    return {
        title: normalizeTitle(tab.title || tab.url, tab.url),
        service: parsed.service,
        page: parsed.page,
        youtubeChannel: meta.youtubeChannel || "",
        mode: isActive ? "active" : "background",
        start,
        end,
        tabId: tab.id
    };
}

async function appendSessions(nextSessions) {
    const sessions = await ensureSessionCache();
    const compactNext = normalizeSessions(nextSessions);
    const merged = mergeCompactSessions(sessions, compactNext);
    setSessionCache(merged);
    await chrome.storage.local.set({
        [SESSIONS_KEY]: merged,
        [SCHEMA_VERSION_KEY]: SCHEMA_VERSION
    });
}

async function getState(knownRevision = "") {
    await init();
    const [sessions, storage, tabs] = await Promise.all([
        ensureSessionCache(),
        chrome.storage.local.get([SETTINGS_KEY]),
        chrome.tabs.query({})
    ]);

    const liveEnd = Date.now();
    const liveStart = lastTick || liveEnd;
    const liveSessions = liveEnd - liveStart >= MIN_SESSION_MS
        ? tabs
            .filter((tab) => isTrackable(tab.url))
            .map((tab) => createSessionFromTab(tab, liveStart, liveEnd))
            .filter(Boolean)
        : [];

    const revision = getSessionsRevision(sessions);
    return {
        sessions: knownRevision === revision ? null : sessions.map(expandSession),
        liveSessions,
        revision,
        settings: normalizeSettings(storage[SETTINGS_KEY]),
        openTabs: tabs
            .filter((tab) => isTrackable(tab.url))
            .map((tab) => {
                const parsed = parseUrl(tab.url);
                return {
                    url: tab.url,
                    title: normalizeTitle(tab.title || tab.url, tab.url),
                    service: parsed.service,
                    page: parsed.page,
                    youtubeChannel: getTabMeta(tab).youtubeChannel || "",
                    active: idleState === "active" && focusedWindowId !== null && tab.active && tab.windowId === focusedWindowId
                };
            })
    };
}

async function importData(payload) {
    if (!payload || typeof payload !== "object") return { ok: false, error: "Invalid import payload" };

    const importedSessions = Array.isArray(payload.sessions)
        ? normalizeSessions(payload.sessions)
        : normalizeSessions(convertTwitchWatchTime(payload));

    if (importedSessions.length === 0) {
        return { ok: false, error: "No importable sessions found" };
    }

    const [storage, current] = await Promise.all([
        chrome.storage.local.get([SETTINGS_KEY]),
        ensureSessionCache()
    ]);
    const settings = Array.isArray(payload.sessions) ? normalizeSettings(payload.settings || storage[SETTINGS_KEY]) : normalizeSettings(storage[SETTINGS_KEY]);
    const merged = mergeCompactSessions(current, importedSessions);
    setSessionCache(merged);

    await chrome.storage.local.set({
        [SESSIONS_KEY]: merged,
        [SETTINGS_KEY]: settings,
        [SCHEMA_VERSION_KEY]: SCHEMA_VERSION
    });

    return { ok: true, imported: importedSessions.length };
}

async function saveCheckpoint(value) {
    lastTick = value;
    await chrome.storage.local.set({ [CHECKPOINT_KEY]: value });
}

function normalizeSessions(sessions) {
    return (Array.isArray(sessions) ? sessions : [])
        .map(compactSession)
        .filter(Boolean);
}

function compactSession(item) {
    if (Array.isArray(item)) {
        const start = Math.floor(Number(item[0]));
        const duration = Math.max(1, Math.round(Number(item[1])));
        const page = parseUrl(String(item[3] || "")).page;
        if (!Number.isFinite(start) || !Number.isFinite(duration) || !isTrackable(page)) return null;

        const compact = [
            start,
            duration,
            Number(item[2]) === 1 ? 1 : 0,
            page,
            Math.max(0, Math.floor(Number(item[4]) || 0))
        ];
        const title = String(item[5] || "").trim();
        const channel = String(item[6] || "").trim();
        if (title || channel) compact[5] = title;
        if (channel) compact[6] = channel;
        return compact;
    }

    if (!item || typeof item !== "object") return null;
    const sourceUrl = String(item.page || item.url || "");
    if (!isTrackable(sourceUrl)) return null;

    const page = parseUrl(sourceUrl).page;
    const startMs = Number(item.start);
    const endMs = Number(item.end);
    const durationSeconds = Number(item.durationSeconds ?? item.duration);
    if (!Number.isFinite(startMs) || startMs <= 0) return null;

    const start = Math.floor(startMs / 1000);
    const duration = Number.isFinite(endMs) && endMs > startMs
        ? Math.max(1, Math.floor(endMs / 1000) - start)
        : Math.max(1, Math.round(durationSeconds || 0));
    if (!Number.isFinite(duration) || duration <= 0) return null;

    const titleValue = normalizeTitle(item.title || page, page);
    const title = titleValue && titleValue !== page ? titleValue : "";
    const channel = String(item.youtubeChannel || "").trim();
    const compact = [
        start,
        duration,
        item.mode === "background" ? 1 : 0,
        page,
        Math.max(0, Math.floor(Number(item.tabId) || 0))
    ];
    if (title || channel) compact[5] = title;
    if (channel) compact[6] = channel;
    return compact;
}

function expandSession(item) {
    const start = Number(item[0]) * 1000;
    const duration = Math.max(1, Number(item[1])) * 1000;
    const page = String(item[3] || "");
    const parsed = parseUrl(page);
    return {
        title: String(item[5] || page),
        service: parsed.service,
        page: parsed.page,
        youtubeChannel: String(item[6] || ""),
        mode: Number(item[2]) === 1 ? "background" : "active",
        start,
        end: start + duration
    };
}

function mergeCompactSessions(current, next) {
    const result = current.slice(-MAX_SESSIONS);
    const lastByTab = new Map();
    const scanStart = Math.max(0, result.length - 5000);

    for (let index = scanStart; index < result.length; index += 1) {
        const tabId = Number(result[index][4]) || 0;
        if (tabId) lastByTab.set(tabId, index);
    }

    for (const session of next) {
        const tabId = Number(session[4]) || 0;
        const previousIndex = tabId ? lastByTab.get(tabId) : undefined;
        const previous = previousIndex === undefined ? null : result[previousIndex];

        if (previous && sameSessionTarget(previous, session)) {
            const previousEnd = Number(previous[0]) + Number(previous[1]);
            const sessionEnd = Number(session[0]) + Number(session[1]);
            if (Number(session[0]) <= previousEnd + MERGE_GAP_SECONDS) {
                previous[1] = Math.max(previousEnd, sessionEnd) - Number(previous[0]);
                if (!previous[5] && session[5]) previous[5] = session[5];
                if (!previous[6] && session[6]) previous[6] = session[6];
                continue;
            }
        }

        result.push(session);
        if (tabId) lastByTab.set(tabId, result.length - 1);
    }

    return result.slice(-MAX_SESSIONS);
}

function sameSessionTarget(left, right) {
    return Number(left[2]) === Number(right[2])
        && String(left[3]) === String(right[3])
        && valuesCompatible(left[5], right[5])
        && valuesCompatible(left[6], right[6]);
}

function valuesCompatible(left, right) {
    return !left || !right || String(left) === String(right);
}

async function migrateStoredSessions() {
    const storage = await chrome.storage.local.get([SESSIONS_KEY, SCHEMA_VERSION_KEY]);
    const sessions = normalizeSessions(storage[SESSIONS_KEY]).slice(-MAX_SESSIONS);
    setSessionCache(sessions);
    if (storage[SCHEMA_VERSION_KEY] === SCHEMA_VERSION) return;

    await chrome.storage.local.set({
        [SESSIONS_KEY]: sessions.slice(-MAX_SESSIONS),
        [SCHEMA_VERSION_KEY]: SCHEMA_VERSION
    });
}

function ensureSessionCache() {
    if (sessionCache) return Promise.resolve(sessionCache);
    if (!sessionCachePromise) {
        sessionCachePromise = chrome.storage.local.get([SESSIONS_KEY]).then((storage) => {
            sessionCache = normalizeSessions(storage[SESSIONS_KEY]);
            return sessionCache;
        });
    }
    return sessionCachePromise;
}

function setSessionCache(sessions) {
    sessionCache = sessions;
    sessionCachePromise = Promise.resolve(sessions);
}

function getSessionsRevision(sessions) {
    const last = sessions[sessions.length - 1] || [];
    return [
        sessions.length,
        last[0] || 0,
        last[1] || 0,
        last[2] || 0,
        last[3] || "",
        last[6] || ""
    ].join(":");
}

function convertTwitchWatchTime(payload) {
    const sessions = [];
    const dayTotals = new Map();
    const channelNames = new Map();
    let earliestTimestamp = Infinity;

    for (const [key, value] of Object.entries(payload)) {
        const match = key.match(/^day_(.+)_(\d+)$/);
        if (!match) continue;

        const channel = normalizeTwitchImportChannel(match[1]);
        const timestamp = normalizeImportedTimestamp(match[2]);
        const seconds = Number(value);
        if (!channel || !Number.isFinite(timestamp) || !Number.isFinite(seconds) || seconds <= 0) continue;

        const channelKey = channel.toLowerCase();
        const url = `https://www.twitch.tv/${encodeURIComponent(channelKey)}`;
        const parsed = parseUrl(url);
        channelNames.set(channelKey, channelNames.get(channelKey) || channel);
        dayTotals.set(channelKey, (dayTotals.get(channelKey) || 0) + seconds);
        earliestTimestamp = Math.min(earliestTimestamp, timestamp);
        sessions.push({
            url,
            title: channel,
            service: parsed.service,
            page: parsed.page,
            mode: "active",
            source: "twitchWatchTime",
            start: timestamp,
            end: timestamp + Math.round(seconds * 1000)
        });
    }

    const archiveEnd = Number.isFinite(earliestTimestamp)
        ? Math.min(normalizeImportedTimestamp(payload.lastCleanUp) || earliestTimestamp - 1, earliestTimestamp - 1)
        : Date.now();
    for (const [key, value] of Object.entries(payload)) {
        const match = key.match(/^channel_(.+)$/);
        if (!match) continue;

        const channel = normalizeTwitchImportChannel(match[1]);
        const totalSeconds = Number(value);
        if (!channel || !Number.isFinite(totalSeconds) || totalSeconds <= 0) continue;

        const channelKey = channel.toLowerCase();
        const importedSeconds = dayTotals.get(channelKey) || 0;
        const missingSeconds = Math.max(0, totalSeconds - importedSeconds);
        if (missingSeconds <= 0) continue;

        const title = channelNames.get(channelKey) || channel;
        const url = `https://www.twitch.tv/${encodeURIComponent(channelKey)}`;
        const parsed = parseUrl(url);
        sessions.push({
            url,
            title,
            service: parsed.service,
            page: parsed.page,
            mode: "active",
            source: "twitchWatchTimeTotalRemainder",
            start: archiveEnd - Math.round(missingSeconds * 1000),
            end: archiveEnd
        });
    }

    return sessions;
}

function normalizeTwitchImportChannel(value) {
    return String(value || "").trim();
}

function normalizeImportedTimestamp(value) {
    const timestamp = Number(value);
    if (!Number.isFinite(timestamp) || timestamp <= 0) return 0;
    return timestamp < 1_000_000_000_000 ? timestamp * 1000 : timestamp;
}

function normalizeSettings(value = {}) {
    return {
        blacklist: Array.isArray(value.blacklist)
            ? value.blacklist.map((item) => String(item).trim()).filter(Boolean)
            : [],
        showBackground: value.showBackground !== false
    };
}

function parseUrl(url) {
    try {
        const parsed = new URL(url);
        const service = parsed.hostname.replace(/^www\./i, "").toLowerCase();
        const path = parsed.pathname.replace(/\/+$/, "") || "/";
        const normalizedPath = normalizePagePath(service, path);
        return {
            service,
            page: `${parsed.protocol}//${service}${normalizedPath}`
        };
    } catch {
        return { service: "", page: url };
    }
}

function normalizePagePath(service, path) {
    const normalizedPath = path.toLowerCase();
    if (!isGoogleService(service) || !normalizedPath.startsWith("/maps")) return normalizedPath;

    const segments = normalizedPath.split("/").filter(Boolean);
    const section = segments[1] || "";
    if (section === "place" || section === "search") {
        const subject = segments[2] && !segments[2].startsWith("@") && !segments[2].startsWith("data=")
            ? `/${segments[2]}`
            : "";
        return `/maps/${section}${subject}`;
    }
    if (section === "dir") return "/maps/dir";
    return "/maps";
}

function isGoogleService(service) {
    return service === "google.com"
        || service.startsWith("maps.google.")
        || /^google\.[a-z.]+$/i.test(service);
}

function isTrackable(url) {
    return /^https?:\/\//i.test(String(url || ""));
}

function getTabMeta(tab) {
    const meta = tabMeta.get(tab.id);
    if (!meta) return {};
    if (meta.url && meta.url !== tab.url) return {};
    if (Date.now() - meta.updatedAt > 60_000) return {};
    return meta;
}

function normalizeTitle(title, url) {
    const value = String(title || "");
    try {
        const parsed = new URL(url);
        if (/^(www\.)?twitch\.tv$/i.test(parsed.hostname)) {
            const channel = parsed.pathname.split("/").filter(Boolean)[0];
            if (channel && !["directory", "videos", "clip", "p"].includes(channel)) return channel;
        }
    } catch {
        // Keep original title.
    }
    return value;
}

init();
