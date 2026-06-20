const SESSIONS_KEY = "webTimeTrackerSessions";

const state = {
    sessions: [],
    storedSessions: [],
    liveSessions: [],
    revision: "",
    settings: { blacklist: [], showBackground: true },
    blacklist: [],
    openTabs: [],
    period: "day",
    groupMode: "service",
    drillService: "",
    query: ""
};

let savingSettings = false;
let settingsSaveVersion = 0;
let settingsOpen = false;

const els = {
    status: document.getElementById("status"),
    rows: document.getElementById("rows"),
    groupMode: document.getElementById("groupMode"),
    toolbar: document.getElementById("toolbar"),
    search: document.getElementById("search"),
    drillBack: document.getElementById("drillBack"),
    drillLabel: document.getElementById("drillLabel"),
    customRange: document.getElementById("customRange"),
    customFrom: document.getElementById("customFrom"),
    customTo: document.getElementById("customTo"),
    blacklist: document.getElementById("blacklist"),
    blacklistTags: document.getElementById("blacklistTags"),
    showBackground: document.getElementById("showBackground")
};

document.getElementById("settingsBtn").addEventListener("click", toggleSettings);
document.getElementById("refreshBtn").addEventListener("click", load);
document.getElementById("exportBtn").addEventListener("click", exportData);
document.getElementById("importBtn").addEventListener("click", () => document.getElementById("importFile").click());
document.getElementById("importFile").addEventListener("change", importData);
document.getElementById("clearBtn").addEventListener("click", clearData);
els.blacklist.addEventListener("keydown", handleBlacklistKeydown);
els.showBackground.addEventListener("change", saveSettings);

document.querySelectorAll("[data-period]").forEach((button) => {
    button.addEventListener("click", () => {
        state.period = button.dataset.period;
        document.querySelectorAll("[data-period]").forEach((item) => item.classList.toggle("active", item === button));
        els.customRange.classList.toggle("hidden", state.period !== "custom");
        render();
    });
});

els.groupMode.addEventListener("change", () => {
    state.groupMode = els.groupMode.value;
    state.drillService = "";
    render();
});

els.search.addEventListener("input", () => {
    state.query = els.search.value.trim().toLowerCase();
    render();
});

els.drillBack.addEventListener("click", () => {
    state.drillService = "";
    state.groupMode = "service";
    els.groupMode.value = "service";
    render();
});

els.customFrom.addEventListener("change", render);
els.customTo.addEventListener("change", render);

setInterval(load, 1000);
load();

function toggleSettings() {
    settingsOpen = !settingsOpen;
    document.getElementById("mainView").classList.toggle("hidden", settingsOpen);
    document.getElementById("settingsView").classList.toggle("hidden", !settingsOpen);
    const button = document.getElementById("settingsBtn");
    button.innerHTML = settingsOpen ? "&#8617;" : "&#9881;";
    button.classList.toggle("back-button", settingsOpen);
    button.title = settingsOpen ? "Back" : "Settings";
    button.setAttribute("aria-label", button.title);
}

function load() {
    chrome.runtime.sendMessage({ type: "wtt_get_state", knownRevision: state.revision }, (response) => {
        if (!response) return;

        if (Array.isArray(response.sessions)) state.storedSessions = response.sessions;
        state.liveSessions = Array.isArray(response.liveSessions) ? response.liveSessions : [];
        state.revision = String(response.revision || "");
        state.sessions = state.storedSessions.concat(state.liveSessions);
        state.openTabs = response.openTabs || [];

        if (!savingSettings) {
            state.settings = response.settings || { blacklist: [], showBackground: true };
            state.blacklist = [...(state.settings.blacklist || [])];
            els.showBackground.checked = state.settings.showBackground !== false;
            renderBlacklist();
        }

        render();
    });
}

function render() {
    const rows = buildRows();
    const selectedTotal = rows.reduce((sum, row) => sum + row.selected, 0);
    const max = Math.max(1, ...rows.map((row) => row.selected));

    document.body.classList.toggle("custom-period", state.period === "custom");
    els.status.textContent = `${formatDuration(selectedTotal)} selected`;
    renderDrillState();

    els.rows.innerHTML = "";
    els.rows.classList.toggle("empty", rows.length === 0);

    for (const row of rows) {
        const item = document.createElement("button");
        item.type = "button";
        item.className = `time-row ${row.open ? "open" : ""} ${row.canDrill ? "clickable" : ""}`;
        item.innerHTML = `
            <span class="row-title" title="${escapeHtml(row.title)}">${escapeHtml(row.label)}<small>${escapeHtml(row.subtitle || "")}</small></span>
            <span class="row-time selected">${formatDuration(row.selected)}</span>
            <span class="row-time">${formatDuration(row.day)}</span>
            <span class="row-time">${formatDuration(row.week)}</span>
            <span class="row-time">${formatDuration(row.month)}</span>
            <span class="row-time">${formatDuration(row.all)}</span>
            <span class="row-bar" style="width:${Math.max(2, row.selected / max * 100)}%"></span>
        `;

        if (row.canDrill) {
            item.addEventListener("click", () => {
                state.drillService = row.key;
                state.groupMode = "page";
                els.groupMode.value = "page";
                render();
            });
        }

        els.rows.appendChild(item);
    }
}

function renderDrillState() {
    const drilled = !!state.drillService;
    els.drillBack.classList.toggle("hidden", !drilled);
    els.toolbar.classList.toggle("drilled", drilled);
    els.drillLabel.classList.toggle("hidden", !drilled);
    els.drillLabel.textContent = drilled ? `Pages inside ${state.drillService}` : "";
}

function buildRows() {
    const blacklist = state.settings.blacklist || [];
    const periods = getPeriodRanges();
    const map = new Map();
    const openKeys = getOpenKeys();
    const group = state.drillService ? "page" : state.groupMode;

    for (const session of state.sessions) {
        if (isBlacklisted(session.page || session.url, blacklist)) continue;
        if (!state.settings.showBackground && session.mode === "background") continue;
        if (state.drillService && session.service !== state.drillService) continue;

        const key = getGroupKey(session, group);
        if (!key) continue;

        const row = ensureRow(map, key, group, session);
        row.selected += overlap(session, periods.selected.start, periods.selected.end);
        row.day += overlap(session, periods.day.start, periods.day.end);
        row.week += overlap(session, periods.week.start, periods.week.end);
        row.month += overlap(session, periods.month.start, periods.month.end);
        row.all += Math.max(0, session.end - session.start);
    }

    return [...map.values()]
        .filter((row) => row.all > 0)
        .filter((row) => {
            const text = `${row.label} ${row.subtitle} ${row.title}`.toLowerCase();
            return !state.query || text.includes(state.query);
        })
        .map((row) => ({
            ...row,
            open: openKeys.has(row.key),
            canDrill: !state.drillService && group === "service"
        }))
        .sort((a, b) => Number(b.open) - Number(a.open) || b.selected - a.selected || b.all - a.all);
}

function ensureRow(map, key, group, session) {
    if (!map.has(key)) {
        const title = group === "service" || group === "channel" ? key : session.title || session.page;
        map.set(key, {
            key,
            label: getRowLabel(session, group, key),
            subtitle: getRowSubtitle(session, group),
            title,
            selected: 0,
            day: 0,
            week: 0,
            month: 0,
            all: 0
        });
    }
    return map.get(key);
}

function getOpenKeys() {
    const group = state.drillService ? "page" : state.groupMode;
    const keys = new Set();
    for (const tab of state.openTabs) {
        if (state.drillService && tab.service !== state.drillService) continue;
        keys.add(getGroupKey(tab, group));
    }
    return keys;
}

function getPeriodRanges() {
    const now = Date.now();
    const day = { start: now - 24 * 60 * 60 * 1000, end: now };
    const week = { start: now - 7 * 24 * 60 * 60 * 1000, end: now };
    const month = { start: now - 30 * 24 * 60 * 60 * 1000, end: now };
    const all = { start: 0, end: now };
    const custom = {
        start: els.customFrom.value ? new Date(els.customFrom.value).getTime() : 0,
        end: els.customTo.value ? new Date(els.customTo.value).getTime() : now
    };

    return {
        selected: { day, week, month, all, custom }[state.period] || day,
        day,
        week,
        month,
        all
    };
}

function overlap(session, start, end) {
    const from = Math.max(Number(session.start) || 0, start);
    const to = Math.min(Number(session.end) || 0, end);
    return Math.max(0, to - from);
}

function getGroupKey(session, group) {
    if (group === "service") return session.service;
    if (group === "channel") {
        if (session.service === "youtube.com" && session.youtubeChannel) return `youtube:${session.youtubeChannel}`;
        if (session.service === "twitch.tv") return `twitch:${getTwitchChannel(session.url || session.page) || session.page}`;
        return session.service;
    }
    return String(session.page || "").toLowerCase();
}

function getRowLabel(session, group, key) {
    if (group === "service") return key;
    if (group === "channel") {
        if (key.startsWith("youtube:")) return key.slice("youtube:".length);
        if (key.startsWith("twitch:")) return key.slice("twitch:".length);
        return key;
    }
    if (session.service === "twitch.tv") {
        return getTwitchChannel(session.url || session.page) || getPageLabel(session);
    }
    return getPageLabel(session);
}

function getRowSubtitle(session, group) {
    if (group === "service") return "";
    if (group === "channel") return session.service || "";
    return session.page || "";
}

function getTwitchChannel(url) {
    try {
        const parsed = new URL(url);
        const [channel, type] = parsed.pathname.split("/").filter(Boolean);
        if (!channel || ["directory", "videos", "clip", "p"].includes(channel)) return "";
        if (type && type !== "clip") return "";
        return channel.toLowerCase();
    } catch {
        return "";
    }
}

function handleBlacklistKeydown(event) {
    if (event.key !== "Enter" && event.key !== ",") return;
    event.preventDefault();
    addBlacklistTag(els.blacklist.value);
    saveSettings();
}

function addBlacklistTag(value, shouldRender = true) {
    const item = String(value || "").trim();
    if (!item) return;
    if (!state.blacklist.some((entry) => entry.toLowerCase() === item.toLowerCase())) {
        state.blacklist.push(item);
    }
    els.blacklist.value = "";
    if (shouldRender) renderBlacklist();
}

function renderBlacklist() {
    els.blacklistTags.innerHTML = "";
    for (const item of state.blacklist) {
        const chip = document.createElement("span");
        chip.className = "blacklist-tag";
        chip.textContent = item;

        const remove = document.createElement("button");
        remove.type = "button";
        remove.textContent = "x";
        remove.addEventListener("click", () => {
            state.blacklist = state.blacklist.filter((entry) => entry !== item);
            state.settings.blacklist = [...state.blacklist];
            renderBlacklist();
            render();
            saveSettings();
        });
        chip.appendChild(remove);
        els.blacklistTags.appendChild(chip);
    }
}

function saveSettings() {
    addBlacklistTag(els.blacklist.value, false);
    state.settings.blacklist = [...state.blacklist];
    state.settings.showBackground = els.showBackground.checked;

    const saveVersion = ++settingsSaveVersion;
    savingSettings = true;
    chrome.runtime.sendMessage({ type: "wtt_save_settings", settings: state.settings }, () => {
        if (saveVersion !== settingsSaveVersion) return;
        savingSettings = false;
        load();
    });
}

function exportData() {
    const includeBlacklisted = document.getElementById("includeBlacklistedExport").checked;
    const blacklist = state.settings.blacklist || [];
    const visibleSessions = includeBlacklisted ? state.sessions : state.sessions.filter((item) => !isBlacklisted(item.page || item.url, blacklist));
    const payload = {
        schemaVersion: 3,
        exportedAt: new Date().toISOString(),
        sessions: visibleSessions.map(toExportSession),
        settings: state.settings
    };
    downloadJson(payload, `web-time-tracker-${new Date().toISOString().slice(0, 10)}.json`);
}

function toExportSession(session) {
    const result = {
        page: session.page,
        mode: session.mode === "background" ? "background" : "active",
        start: Number(session.start) || 0,
        durationSeconds: Math.max(1, Math.round(((Number(session.end) || 0) - (Number(session.start) || 0)) / 1000))
    };
    if (session.title && session.title !== session.page) result.title = session.title;
    if (session.youtubeChannel) result.youtubeChannel = session.youtubeChannel;
    return result;
}

function importData(event) {
    const file = event.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = () => {
        try {
            const payload = JSON.parse(reader.result);
            chrome.runtime.sendMessage({ type: "wtt_import", payload }, (response) => {
                if (!response?.ok) {
                    alert(response?.error || "Import failed");
                    return;
                }
                load();
            });
        } catch (error) {
            alert(`Import failed: ${error.message}`);
        }
    };
    reader.readAsText(file);
    event.target.value = "";
}

function clearData() {
    if (!confirm("Delete all tracked WebTime data?")) return;
    chrome.runtime.sendMessage({ type: "wtt_clear" }, load);
}

function downloadJson(payload, filename) {
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function isBlacklisted(url, blacklist) {
    const value = String(url || "").toLowerCase();
    return blacklist.some((item) => value.includes(item.toLowerCase()));
}

function parseUrl(url) {
    try {
        const parsed = new URL(url);
        const service = parsed.hostname.replace(/^www\./i, "").toLowerCase();
        const path = parsed.pathname.replace(/\/+$/, "") || "/";
        return {
            service,
            page: `${parsed.origin}${path}`.replace(/^https:\/\/www\./i, "https://")
        };
    } catch {
        return { service: "", page: url };
    }
}

function getPageLabel(session) {
    return session.title && session.title !== session.page ? session.title : session.page || session.url;
}

function formatDuration(ms) {
    const totalSeconds = Math.floor(ms / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    if (hours >= 100) return `${hours}h`;
    if (hours) return `${hours}h ${minutes}m`;
    if (minutes) return `${minutes}m ${seconds}s`;
    return `${seconds}s`;
}

function escapeHtml(value) {
    return String(value || "").replace(/[&<>"']/g, (char) => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#039;"
    }[char]));
}


document.querySelectorAll("[data-rate-link]").forEach((link) => {
    if (navigator.userAgent.includes("Firefox")) {
        link.href = link.dataset.firefoxUrl;
    }
});
