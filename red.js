// /top10: RED's Top 10 lists. Only set up when RED_API_KEY is in .env; the key needs just the Torrents scope.
const {
    ActionRowBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, Events, InteractionContextType, MessageFlags, SectionBuilder,
    SeparatorBuilder, SeparatorSpacingSize, SlashCommandBuilder, TextDisplayBuilder, ThumbnailBuilder, escapeMarkdown
} = require('discord.js');
const { createCanvas, loadImage } = require('canvas');

const SITE = 'https://redacted.sh';
const SITE_HOST = new URL(SITE).host;
// RED caches these lists for hours on its side, so there's no point asking more often than this. One request
// returns every category, which keeps the bot far below the API limit of 10 requests per 10 seconds.
const CACHE_MS = 30 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
// When RED says the rate limit is reached: how long to wait if it doesn't say, and the longest wait accepted
const RATE_LIMIT_FALLBACK_S = 10;
const RATE_LIMIT_MAX_WAIT_S = 30;
const PER_PAGE = 5;
// The bot can only edit its reply for 15 minutes, so just before that it goes back to page 1 and the buttons are removed
const PAGE_BUTTONS_MS = 14 * 60_000;
const ACCENT_COLOUR = 0xe0453c;

// Covers bigger than this many pixels on their longest side are scaled down before being attached
const COVER_MAX_SIZE = 1000;
const COVER_TIMEOUT_MS = 10_000;
const COVER_MAX_BYTES = 20 * 1024 * 1024;
const COVER_DOWNLOADS_AT_ONCE = 3;
// All six lists hold at most 60 albums; covers are up to a few hundred KB each
const COVER_CACHE_MAX = 100;
// Image host credentials are fetched again this long before they expire
const IMAGE_AUTH_MARGIN_MS = 60_000;

// The categories RED's API has, by tag. (The Top 10 page on the site also has past month and past year, but the API doesn't.)
const CATEGORIES = [
    { tag: 'day', name: 'Most active, uploaded in the past day' },
    { tag: 'week', name: 'Most active, uploaded in the past week' },
    { tag: 'overall', name: 'Most active of all time' },
    { tag: 'snatched', name: 'Most snatched' },
    { tag: 'data', name: 'Most data transferred' },
    { tag: 'seeded', name: 'Best seeded' }
];

const command = new SlashCommandBuilder()
    .setName('top10')
    .setDescription("RED's Top 10 torrents")
    .setContexts(InteractionContextType.Guild)
    .addStringOption(opt => opt
        .setName('category')
        .setDescription('Which list (default: past day)')
        .addChoices(...CATEGORIES.map(c => ({ name: c.name, value: c.tag }))));

// The API returns names HTML-escaped, as they appear on the site
const decodeHtml = (text) => String(text ?? '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

// Safe inside a Markdown link's text
const linkText = (text) => escapeMarkdown(text).replace(/[[\]]/g, '\\$&');

const n = (x) => Number(x ?? 0).toLocaleString('en-US');
function bytes(x) {
    const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
    let value = Number(x ?? 0);
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    return `${value.toFixed(unit < 3 ? 0 : 1)} ${units[unit]}`;
}

// The cover as attached: its full shape, so clicking the thumbnail shows the whole thing, scaled down only when
// it's bigger than COVER_MAX_SIZE (RED's originals can be several MB)
async function thumbnail(image) {
    const img = await loadImage(image);
    const scale = Math.min(1, COVER_MAX_SIZE / Math.max(img.width, img.height));
    const width = Math.max(1, Math.round(img.width * scale));
    const height = Math.max(1, Math.round(img.height * scale));
    const canvas = createCanvas(width, height);
    canvas.getContext('2d').drawImage(img, 0, 0, width, height);
    return canvas.toBuffer('image/jpeg', { quality: 0.9 });
}

// Runs fn on every item, a few at a time
async function inBatches(items, size, fn) {
    const results = [];
    for (let i = 0; i < items.length; i += size) {
        results.push(...await Promise.all(items.slice(i, i + size).map(fn)));
    }
    return results;
}

// ---- Replies ----

// An album's page on Last.fm, which follows a fixed pattern so needs no lookup. Spaces become +, as Last.fm writes them.
// Brackets are encoded too, since a ) would end the Markdown link early (Sunn O))))
const lastfmPart = (text) => encodeURIComponent(text).replace(/%20/g, '+').replace(/\(/g, '%28').replace(/\)/g, '%29');
const lastfmUrl = (artist, album) => `https://www.last.fm/music/${lastfmPart(artist)}/${lastfmPart(album)}`;

// One album: its details, with the cover on the right when there is one. links is 'lastfm' or 'red';
// cover is the name of the attached cover file, or null.
function albumComponent(r, i, tag, cover, links) {
    const artist = decodeHtml(r.artist);
    const album = decodeHtml(r.groupName);
    const title = (artist ? `${artist} – ` : '') + album;
    // Non-music torrents (no artist) have no Last.fm page, so they keep their RED link
    const url = links === 'lastfm' && artist
        ? lastfmUrl(artist, album)
        : `${SITE}/torrents.php?id=${r.groupId}&torrentid=${r.torrentId}`;
    const edition = [r.format, r.encoding, r.media].filter(Boolean).map(decodeHtml).join(' / ');
    const stats = [
        `${n(r.seeders)} seeding`,
        `${n(r.leechers)} leeching`,
        `${n(r.snatched)} snatched`,
        tag === 'data' && `${bytes(r.data)} transferred`
    ].filter(Boolean).join(' · ');
    const text = new TextDisplayBuilder().setContent([
        `**${i + 1}. [${linkText(title)}](${url})**`,
        [r.groupYear || null, escapeMarkdown(edition)].filter(Boolean).join(' · '),
        stats
    ].filter(Boolean).join('\n'));
    // A section needs something on the right, so an album without a cover is just its text
    return cover
        ? new SectionBuilder().addTextDisplayComponents(text).setThumbnailAccessory(new ThumbnailBuilder().setURL(`attachment://${cover}`))
        : text;
}

module.exports = function setupRed(client, log) {
    const key = process.env.RED_API_KEY;
    if (!key) return [];

    // RED allows 10 requests per 10 seconds per user and answers HTTP 429 with Retry-After (seconds left in the
    // window) when that's exceeded. Then every request to RED waits that long, so the bot doesn't keep hitting
    // the limit, and the refused one is tried once more.
    let pausedUntil = 0;
    async function fetchRed(url, options) {
        for (let attempt = 0; ; attempt++) {
            const wait = pausedUntil - Date.now();
            if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
            const res = await fetch(url, { ...options, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
            if (res.status !== 429 || attempt > 0) return res;
            const seconds = Math.min(Number(res.headers.get('retry-after')) || RATE_LIMIT_FALLBACK_S, RATE_LIMIT_MAX_WAIT_S);
            const until = Date.now() + seconds * 1000;
            // Several requests are usually refused at once; only a new pause is logged
            if (until > pausedUntil + 1000) log.warn(`RED rate limit reached, waiting ${seconds}s`);
            pausedUntil = Math.max(pausedUntil, until);
        }
    }

    async function api(params) {
        const res = await fetchRed(`${SITE}/ajax.php?${new URLSearchParams(params)}`, { headers: { Authorization: key } });
        if (res.status === 429) {
            throw Object.assign(new Error(`rate limited, retry after ${res.headers.get('retry-after') ?? '?'}s`), { userMessage: 'RED is busy, try again in a minute.' });
        }
        const body = await res.json().catch(() => null);
        if (!res.ok || body?.status !== 'success') {
            throw new Error(`${params.action}: HTTP ${res.status}, status ${body?.status ?? 'not JSON'}${body?.error ? ` (${body.error})` : ''}. `
                + 'Check RED_API_KEY, and that the key has the Torrents scope');
        }
        return body.response;
    }

    // ---- The lists ----

    let cache = { at: 0, lists: null, pending: null };

    // Every list at once, from the cache when it's fresh enough
    function lists() {
        if (cache.lists && Date.now() - cache.at < CACHE_MS) return Promise.resolve(cache);
        cache.pending ??= api({ action: 'top10', type: 'torrents', limit: 10 })
            .then(response => {
                cache = { at: Date.now(), lists: response, pending: null };
                return cache;
            })
            .finally(() => { cache.pending = null; });
        return cache.pending;
    }

    // ---- Covers ----
    // Covers on RED's image host need short-lived credentials from the API. The bot downloads them itself and
    // attaches small thumbnails to the reply. The credentials are only ever sent to RED, never posted.

    // Covers download a few at a time, so they share one request for credentials
    let imageAuth = null;
    let imageAuthPending = null;
    function imageCredentials() {
        if (imageAuth && imageAuth.e * 1000 - Date.now() > IMAGE_AUTH_MARGIN_MS) return Promise.resolve(imageAuth);
        imageAuthPending ??= api({ action: 'imgauth' })
            .then(({ h, e, u }) => (imageAuth = { h, e, u }))
            .finally(() => { imageAuthPending = null; });
        return imageAuthPending;
    }

    // Album group ID -> thumbnail, or null for a group with no cover. Failed downloads aren't remembered, so they're tried again.
    const covers = new Map();
    async function cover(r) {
        if (covers.has(r.groupId)) return covers.get(r.groupId);
        let thumb = null;
        const image = decodeHtml(r.wikiImage).trim();
        if (image) {
            const url = new URL(image, SITE);
            if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(`unusable cover URL for group ${r.groupId}`);
            if (url.host === SITE_HOST) {
                const { h, e, u } = await imageCredentials();
                url.searchParams.set('h', h);
                url.searchParams.set('e', e);
                url.searchParams.set('u', u);
            }
            // Covers on other hosts aren't RED's to rate limit
            const res = url.host === SITE_HOST ? await fetchRed(url) : await fetch(url, { signal: AbortSignal.timeout(COVER_TIMEOUT_MS) });
            if (!res.ok) throw new Error(`cover for group ${r.groupId}: HTTP ${res.status}`);
            if (Number(res.headers.get('content-length') ?? 0) > COVER_MAX_BYTES) throw new Error(`cover for group ${r.groupId} is too big`);
            thumb = await thumbnail(Buffer.from(await res.arrayBuffer()));
        }
        if (covers.size >= COVER_CACHE_MAX) covers.delete(covers.keys().next().value);
        covers.set(r.groupId, thumb);
        return thumb;
    }

    // ---- Replies ----

    // Replies whose buttons still work, by message ID: { page, pageCount, links, render }
    const liveReplies = new Map();

    async function replyTop10(interaction) {
        await interaction.deferReply();
        const tag = interaction.options.getString('category') ?? 'day';
        const { at, lists: all } = await lists();
        const list = all.find(c => c.tag === tag);
        if (!list) {
            await interaction.editReply("RED didn't return that list.");
            return;
        }

        const entries = list.results.slice(0, 10);
        // An album whose cover can't be fetched just shows without one
        let failures = 0;
        const thumbs = await inBatches(entries, COVER_DOWNLOADS_AT_ONCE, r => cover(r).catch(err => {
            if (!failures++) log.warn(`/top10 cover: ${err.message}`);
            return null;
        }));
        if (failures > 1) log.warn(`/top10: ${failures} covers couldn't be fetched`);

        const pageCount = Math.max(1, Math.ceil(entries.length / PER_PAGE));
        const heading = `## RED Top 10 · ${CATEGORIES.find(c => c.tag === tag)?.name ?? decodeHtml(list.caption)}`;

        // Everything in one container, so the albums line up in a single frame. Links go to Last.fm by default,
        // since most people aren't on RED; a button switches them to RED and back.
        const render = (page, links, ended = false) => {
            const container = new ContainerBuilder().setAccentColor(ACCENT_COLOUR)
                .addTextDisplayComponents(new TextDisplayBuilder().setContent(heading));
            const start = page * PER_PAGE;
            // Only the covers on this page are attached; each edit replaces the attachments
            const files = [];
            const shown = entries.slice(start, start + PER_PAGE).map((r, i) => {
                const thumb = thumbs[start + i];
                const name = thumb && `cover-${start + i + 1}.jpg`;
                if (thumb) files.push({ attachment: thumb, name });
                return albumComponent(r, start + i, tag, name, links);
            });
            if (!shown.length) container.addTextDisplayComponents(new TextDisplayBuilder().setContent('Nothing in this list right now.'));
            for (const album of shown) {
                container.addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small));
                if (album instanceof SectionBuilder) container.addSectionComponents(album);
                else container.addTextDisplayComponents(album);
            }
            container.addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small));
            const paging = pageCount > 1 && !ended;
            container.addTextDisplayComponents(new TextDisplayBuilder().setContent(
                `-# ${paging ? `Page ${page + 1}/${pageCount} · ` : ''}Fetched <t:${Math.floor(at / 1000)}:R>`));
            if (!ended && shown.length) {
                const buttons = paging ? [
                    new ButtonBuilder().setCustomId('top10:prev').setLabel('Previous')
                        .setStyle(ButtonStyle.Secondary).setDisabled(page === 0),
                    new ButtonBuilder().setCustomId('top10:next').setLabel('Next')
                        .setStyle(ButtonStyle.Secondary).setDisabled(page === pageCount - 1)
                ] : [];
                // A different colour from the page buttons, so it reads as its own control
                buttons.push(new ButtonBuilder().setCustomId('top10:links')
                    .setLabel(links === 'lastfm' ? 'RED links' : 'Last.fm links').setStyle(ButtonStyle.Primary));
                container.addActionRowComponents(new ActionRowBuilder().addComponents(...buttons));
            }
            return { flags: MessageFlags.IsComponentsV2, components: [container], files, attachments: [], allowedMentions: { parse: [] } };
        };

        const state = { page: 0, pageCount, links: 'lastfm', render };
        const message = await interaction.editReply(render(state.page, state.links));
        liveReplies.set(message.id, state);
        // When the buttons go, the reply goes back to page 1 but keeps whichever links it was showing
        setTimeout(() => {
            liveReplies.delete(message.id);
            interaction.editReply(render(0, state.links, true)).catch(() => {});
        }, PAGE_BUTTONS_MS).unref();
    }

    async function pressButton(interaction) {
        const state = liveReplies.get(interaction.message.id);
        if (!state) {
            // From before a restart. The whole reply is made of components, so they can't just be removed.
            await interaction.reply({ content: 'These buttons have expired, run /top10 again.', flags: MessageFlags.Ephemeral });
            return;
        }
        if (interaction.customId === 'top10:links') {
            state.links = state.links === 'lastfm' ? 'red' : 'lastfm';
        } else {
            const step = interaction.customId === 'top10:next' ? 1 : -1;
            state.page = Math.min(Math.max(state.page + step, 0), state.pageCount - 1);
        }
        await interaction.update(state.render(state.page, state.links));
    }

    client.on(Events.InteractionCreate, async (interaction) => {
        if (interaction.isButton() && interaction.customId.startsWith('top10:')) {
            await pressButton(interaction).catch(err => log.error(`/top10 button failed: ${err.message}`));
            return;
        }
        if (!interaction.isChatInputCommand() || interaction.commandName !== 'top10') return;
        try {
            await replyTop10(interaction);
        } catch (err) {
            log.error(`/top10 failed: ${err.message}`);
            await interaction.editReply(err.userMessage ?? "Couldn't get the Top 10 from RED, try again later.").catch(() => {});
        }
    });

    log.info('RED Top 10 enabled');
    return [command];
};

// For testing
module.exports.lastfmUrl = lastfmUrl;
module.exports.thumbnail = thumbnail;
