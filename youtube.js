let lastPayload = "";

setInterval(sendYouTubeMeta, 2000);
sendYouTubeMeta();

function sendYouTubeMeta() {
    if (!isVideoPage()) return;

    const youtubeChannel = findChannelName();
    if (!youtubeChannel) return;

    const payload = JSON.stringify({ url: location.href, youtubeChannel });
    if (payload === lastPayload) return;
    lastPayload = payload;

    chrome.runtime.sendMessage({
        type: "wtt_page_meta",
        url: location.href,
        youtubeChannel
    }).catch(() => {});
}

function findChannelName() {
    const selectors = location.pathname.startsWith("/shorts/")
        ? [
            ".ytReelChannelBarViewModelChannelName a",
            "yt-reel-channel-bar-view-model a[href*='/@']",
            "ytd-reel-player-overlay-renderer a[href*='/@']"
        ]
        : [
            "ytd-watch-metadata #owner #channel-name a",
            "ytd-watch-metadata #upload-info #channel-name a",
            "ytd-video-owner-renderer #channel-name a",
            "ytd-video-owner-renderer a[href*='/@']"
        ];

    for (const selector of selectors) {
        for (const element of document.querySelectorAll(selector)) {
            if (!isVisible(element)) continue;
            const value = element.textContent?.trim() || channelFromHref(element.href);
            if (value) return value.replace(/^@/, "");
        }
    }

    return "";
}

function isVideoPage() {
    return location.pathname === "/watch" || location.pathname.startsWith("/shorts/");
}

function isVisible(element) {
    if (!element || element.closest("[hidden], [aria-hidden='true']")) return false;
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden") return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
}

function channelFromHref(value) {
    try {
        const segment = new URL(value, location.origin).pathname.split("/").filter(Boolean)[0] || "";
        return decodeURIComponent(segment).replace(/^@/, "");
    } catch {
        return "";
    }
}
