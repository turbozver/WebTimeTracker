const SESSIONS_KEY = "webTimeTrackerSessions";
const SETTINGS_KEY = "webTimeTrackerSettings";
const MAX_SESSIONS = 150000;
const MIN_SESSION_MS = 500;

let lastTick = Date.now();
let focusedWindowId = null;
let idleState = "active";
let initialized = false;
let flushPromise = null;
const tabMeta = new Map();

chrome.runtime.onInstalled.addListener(init);
chrome.runtime.onStartup.addListener(init);
chrome.tabs.onActivated.addListener(() => flushOpenTabs());
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.url || changeInfo.title || changeInfo.status === "complete") flushOpenTabs();
});
chrome.tabs.onRemoved.addListener((tabId) => {
    tabMeta.delete(tabId);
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
        getState().then(sendResponse);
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
        chrome.storage.local.set({ [SESSIONS_KEY]: [] }, () => sendResponse({ ok: true }));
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

async function init() {
    if (initialized) return;
    initialized = true;
    chrome.alarms.create("webTimeTrackerFlush", { periodInMinutes: 1 });
    chrome.idle.setDetectionInterval(60);
    try {
        const window = await chrome.windows.getLastFocused();
        focusedWindowId = window?.id ?? null;
    } catch {
        focusedWindowId = null;
    }
    lastTick = Date.now();
}

function flushOpenTabs() {
    if (flushPromise) return flushPromise;
    flushPromise = doFlushOpenTabs().finally(() => {
        flushPromise = null;
    });
    return flushPromise;
}

async function doFlushOpenTabs() {
    const now = Date.now();
    const duration = now - lastTick;
    if (duration < MIN_SESSION_MS) return;

    const tabs = await chrome.tabs.query({});
    const sessions = tabs
        .filter((tab) => isTrackable(tab.url))
        .map((tab) => createSessionFromTab(tab, lastTick, now))
        .filter(Boolean);

    lastTick = now;
    if (sessions.length === 0) return;
    await appendSessions(sessions);
}

function createSessionFromTab(tab, start, end) {
    const parsed = parseUrl(tab.url);
    const isActive = idleState === "active" && focusedWindowId !== null && tab.active && tab.windowId === focusedWindowId;
    const meta = getTabMeta(tab);

    return {
        url: tab.url,
        title: normalizeTitle(tab.title || tab.url, tab.url),
        service: parsed.service,
        page: parsed.page,
        youtubeChannel: meta.youtubeChannel || "",
        mode: isActive ? "active" : "background",
        start,
        end
    };
}

function appendSessions(nextSessions) {
    return new Promise((resolve) => {
        chrome.storage.local.get([SESSIONS_KEY], (data) => {
            const sessions = Array.isArray(data[SESSIONS_KEY]) ? data[SESSIONS_KEY] : [];
            chrome.storage.local.set({ [SESSIONS_KEY]: sessions.concat(nextSessions).slice(-MAX_SESSIONS) }, resolve);
        });
    });
}

async function getState() {
    await flushOpenTabs();

    const [storage, tabs] = await Promise.all([
        chrome.storage.local.get([SESSIONS_KEY, SETTINGS_KEY]),
        chrome.tabs.query({})
    ]);

    return {
        sessions: Array.isArray(storage[SESSIONS_KEY]) ? storage[SESSIONS_KEY] : [],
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
        : convertTwitchWatchTime(payload);

    if (importedSessions.length === 0) {
        return { ok: false, error: "No importable sessions found" };
    }

    const storage = await chrome.storage.local.get([SESSIONS_KEY, SETTINGS_KEY]);
    const current = Array.isArray(storage[SESSIONS_KEY]) ? storage[SESSIONS_KEY] : [];
    const settings = Array.isArray(payload.sessions) ? normalizeSettings(payload.settings || storage[SETTINGS_KEY]) : normalizeSettings(storage[SETTINGS_KEY]);

    await chrome.storage.local.set({
        [SESSIONS_KEY]: current.concat(importedSessions).slice(-MAX_SESSIONS),
        [SETTINGS_KEY]: settings
    });

    return { ok: true, imported: importedSessions.length };
}

function normalizeSessions(sessions) {
    return sessions
        .filter((item) => isTrackable(item.url))
        .map((item) => ({
            ...item,
            ...parseUrl(item.url),
            mode: item.mode === "background" ? "background" : "active",
            title: normalizeTitle(item.title || item.url, item.url),
            youtubeChannel: String(item.youtubeChannel || ""),
            start: Number(item.start) || Date.now(),
            end: Number(item.end) || Date.now()
        }))
        .filter((item) => item.end > item.start);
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
        const normalizedPath = path.toLowerCase();
        return {
            service,
            page: `${parsed.protocol}//${service}${normalizedPath}`
        };
    } catch {
        return { service: "", page: url };
    }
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
