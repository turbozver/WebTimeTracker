let lastPayload = "";

setInterval(sendYouTubeMeta, 2000);
sendYouTubeMeta();

function sendYouTubeMeta() {
    if (location.pathname !== "/watch") return;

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
    const selectors = [
        "#owner #channel-name a",
        "#upload-info #channel-name a",
        "ytd-video-owner-renderer #channel-name a",
        "ytd-channel-name a"
    ];

    for (const selector of selectors) {
        const value = document.querySelector(selector)?.textContent?.trim();
        if (value) return value;
    }

    return "";
}
