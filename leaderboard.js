const fs = require('fs');
const path = require('path');
const {
    ActionRowBuilder,
    AttachmentBuilder,
    GatewayIntentBits,
    ButtonBuilder,
    ButtonStyle,
    ChannelType,
    ContainerBuilder,
    EmbedBuilder,
    Events,
    InteractionContextType,
    MediaGalleryBuilder,
    MediaGalleryItemBuilder,
    MessageFlags,
    PermissionFlagsBits,
    Routes,
    SectionBuilder,
    SlashCommandBuilder,
    TextDisplayBuilder,
    ThumbnailBuilder
} = require('discord.js');
const {
    openDatabase, hasMedia, createdAt, usageInBackground, profileInBackground,
    votesByMonthInBackground, votesByAuthorInBackground, votesByMessageInBackground,
    votingHabitsInBackground, emojiByMonthInBackground, emojiStatsInBackground, channelStatsInBackground,
    channelDetailInBackground
} = require('./leaderboard-db');
const { renderLineChart, emojiIconUrl } = require('./leaderboard-chart');
const {
    wilson, spanOf, alignToMonths, runningTotal, rankHaters, rankFans, pickTop, parseMonth, trimMonths, ratioSeries, trendOf, peakMonth,
    summariseEmoji, summarisePairs, peakIndex, biggest, MIN_MAGNET_MESSAGES, MIN_HATER_TOTAL_DOWNVOTES, MIN_FAN_TOTAL_UPVOTES
} = require('./leaderboard-stats');

const CONFIG_PATH = path.join(__dirname, 'leaderboard-config.json');
const DB_PATH = path.join(__dirname, 'leaderboard.db');
const TOP_N = 10;
// /topmessages shows up to this many pages of TOP_N, and its page buttons last this long
const MAX_PAGES = 5;
const PAGE_BUTTONS_MS = 14 * 60_000;
const SCAN_CONCURRENCY = 5;
const READ_PERMS = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory];
const SCANNED_CHANNEL_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement];

const AVERAGE_COLOUR = '#80848e'; // the average user's dashed line, grey so it never reads as a person
const WILSON_EXPLAINER = 'Explaining the Wilson bound (i.e. why things are ordered like this): http://alecbenzer.com/blog/how-to-sort-ratings/';
const MIN_CHANNEL_VOTES = 100;     // votes a channel needs before /channels ranks its approval
const MIN_CHANNEL_MESSAGES = 50;   // messages (with a reaction, or a vote) before /channels ranks an average or a share
const MIN_MEDIA_GROUP = 25;        // media and text messages with a vote a channel needs for the media edge
const MIN_TREND_PRIOR = 100;       // score in the year before, below which a trend ratio is just noise
const MIN_VOTES = 20;          // votes someone needs before /votes ranks their approval or habits
const EMOJI_GRAPH_MAX = 10;    // lines on /emojigraph, as many as the chart palette has colours for
const EMOJI_COMPANIONS = 5;    // other emojis /emoji lists as showing up on the same messages
const EMOJI_COMPANIONS_FETCHED = 6; // one more than shown, so a vote emoji's companion can be left out
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const HABITS_REFRESH_MS = 10 * 60_000;

const DAY = 24 * 60 * 60 * 1000;
const PERIODS = {
    day: { label: 'Past day', ms: DAY },
    week: { label: 'Past week', ms: 7 * DAY },
    month: { label: 'Past month', ms: 30 * DAY },
    year: { label: 'Past year', ms: 365 * DAY }
};

// ---- /featured dates ----
// "1 year ago" means the same calendar day, in the configured timezone (or the bot machine's own)

const FEATURED_AGO = ['1 week', '1 month', ...Array.from({ length: 10 }, (_, i) => `${i + 1} year${i ? 's' : ''}`)];
const FEATURED_CANDIDATES = 25; // top messages of the day tried, in case some are deleted or in private channels
const FEATURED_CHECK_MS = 30_000;
const FEATURED_WINDOW_MINUTES = 5; // the daily post only goes out this soon after its time, never later

function parseAgo(text) {
    const match = String(text).trim().match(/^(\d+)\s*(day|week|month|year)s?$/i);
    if (!match) throw new Error(`"${text}" isn't a time like "1 week", "1 month" or "2 years"`);
    const amount = Number(match[1]);
    const unit = match[2].toLowerCase();
    return { amount, unit, label: `${amount} ${unit}${amount === 1 ? '' : 's'}` };
}

// The calendar date (and time) at a moment in a timezone; null timezone means the machine's own
function zonedParts(ms, timezone) {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone ?? undefined, hourCycle: 'h23',
        year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric'
    }).formatToParts(new Date(ms));
    const get = (type) => Number(parts.find(p => p.type === type).value);
    return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute'), second: get('second') };
}

// When a calendar day starts in a timezone, as ms
function startOfDay({ year, month, day }, timezone) {
    const target = Date.UTC(year, month - 1, day);
    let ms = target;
    // Twice, so a day where the clocks change still lands on its midnight
    for (let i = 0; i < 2; i++) {
        const p = zonedParts(ms, timezone);
        ms = target - (Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - ms);
    }
    return ms;
}

// Moves a calendar date back; a day that doesn't exist in the month landed on (Feb 29) becomes its last day
function dateBefore({ year, month, day }, { amount, unit }) {
    if (unit === 'day' || unit === 'week') {
        const d = new Date(Date.UTC(year, month - 1, day - amount * (unit === 'week' ? 7 : 1)));
        return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
    }
    const months = year * 12 + (month - 1) - amount * (unit === 'year' ? 12 : 1);
    const y = Math.floor(months / 12);
    const m = months % 12 + 1;
    return { year: y, month: m, day: Math.min(day, new Date(Date.UTC(y, m, 0)).getUTCDate()) };
}

function parseDay(text) {
    const match = text.trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (!match) return null;
    const [year, month, day] = match.slice(1).map(Number);
    const d = new Date(Date.UTC(year, month - 1, day));
    return d.getUTCMonth() === month - 1 && d.getUTCDate() === day ? { year, month, day } : null;
}

const nextDay = ({ year, month, day }) => dateBefore({ year, month, day }, { amount: -1, unit: 'day' });
const dayKey = ({ year, month, day }) => `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
const dayLabel = ({ year, month, day }) => new Date(Date.UTC(year, month - 1, day))
    .toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' });

// The daily post: "featured" in the config, as one entry or a list. true uses every default.
function parseFeatured(entry) {
    if (!entry) return [];
    return (Array.isArray(entry) ? entry : [entry === true ? {} : entry]).map(e => {
        const time = String(e.time ?? '10:00').trim().match(/^(\d{1,2}):(\d{2})$/);
        if (!time || Number(time[1]) > 23 || Number(time[2]) > 59) throw new Error(`featured time "${e.time}" should be like "10:00" or "18:30"`);
        return {
            channel: String(e.channel ?? 'general').replace(/^#/, ''),
            minute: Number(time[1]) * 60 + Number(time[2]),
            // Only feature messages from this channel (name or ID), or null for every channel
            from: e.from ? String(e.from).replace(/^#/, '') : null,
            emoji: e.emoji ? String(e.emoji) : null,
            ago: parseAgo(e.ago ?? '1 year')
        };
    });
}

function parseTimezone(timezone) {
    if (!timezone) return null;
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    } catch {
        throw new Error(`timezone "${timezone}" isn't a timezone name like "America/Toronto"`);
    }
    return timezone;
}

// Filters shared by /leaderboard and /topmessages. The charts only offer periods long enough to span
// several monthly points
const CHART_PERIODS = ['year'];

// A window for the charts, by month, on top of the filters above
const addWindowOptions = (command) => command
    .addStringOption(opt => opt
        .setName('from')
        .setDescription('First month to include, like 2024 or 2024-03'))
    .addStringOption(opt => opt
        .setName('to')
        .setDescription('Last month to include, like 2025 or 2025-06'));
const addFilterOptions = (command, periods = Object.keys(PERIODS), channelDescription = 'Only count messages in this channel') => command
    .addChannelOption(opt => opt
        .setName('channel')
        .setDescription(channelDescription)
        .addChannelTypes(...SCANNED_CHANNEL_TYPES))
    .addStringOption(opt => opt
        .setName('content')
        .setDescription('Only count messages with media (files, images, link previews, stickers) or text only')
        .addChoices(
            { name: 'All messages', value: 'all' },
            { name: 'Media only', value: 'media' },
            { name: 'Text only', value: 'text' }))
    .addStringOption(opt => opt
        .setName('period')
        .setDescription('Only count messages posted in this time period (default: all time)')
        .addChoices(
            ...periods.map(value => ({ name: PERIODS[value].label, value })),
            { name: 'All time', value: 'all' }));

const emojiOption = (description) => (opt) => opt
    .setName('emoji')
    .setDescription(description)
    .setRequired(true)
    .setAutocomplete(true);

const CHANNEL_SORT_CHOICES = [
    { name: 'Net score', value: 'score' },
    { name: 'Upvotes', value: 'upvotes' },
    { name: 'Downvotes', value: 'downvotes' },
    { name: 'Approval (best)', value: 'approval' },
    { name: 'Score per message with a reaction', value: 'average' },
    { name: 'Most controversial', value: 'controversy' },
    { name: 'Most messages with a reaction', value: 'messages' },
    { name: 'Most people posting', value: 'posters' },
    { name: 'Highest share with media', value: 'media' },
    { name: 'Media vs text edge', value: 'mediaedge' },
    { name: 'Trending (last 12 months vs the 12 before)', value: 'trending' }
];

const commands = [
    addFilterOptions(new SlashCommandBuilder()
        .setName('leaderboard')
        .setDescription('Show who has received or given the most of a reaction')
        .setContexts(InteractionContextType.Guild)
        .addStringOption(emojiOption('The reaction to rank by'))
        .addStringOption(opt => opt
            .setName('type')
            .setDescription('Rank by reactions received (default) or given')
            .addChoices({ name: 'Received', value: 'received' }, { name: 'Given', value: 'given' }))),
    addFilterOptions(new SlashCommandBuilder()
        .setName('topmessages')
        .setDescription('Show the messages with the most of a reaction')
        .setContexts(InteractionContextType.Guild)
        .addStringOption(emojiOption('The reaction to rank messages by'))
        .addUserOption(opt => opt
            .setName('user')
            .setDescription("Only show this person's messages"))),
    addFilterOptions(new SlashCommandBuilder()
        .setName('profile')
        .setDescription("Show someone's reaction stats")
        .setContexts(InteractionContextType.Guild)
        .addUserOption(opt => opt
            .setName('user')
            .setDescription('Whose profile to show (default: you)'))),
    addWindowOptions(addFilterOptions(new SlashCommandBuilder()
        .setName('votegraph')
        .setDescription('Chart upvotes, downvotes or score over time, by when the messages were posted')
        .setContexts(InteractionContextType.Guild)
        .addStringOption(opt => opt
            .setName('mode')
            .setDescription('What to chart (default: score)')
            .addChoices(
                { name: 'Score (upvotes - downvotes)', value: 'score' },
                { name: 'Upvotes', value: 'up' },
                { name: 'Downvotes', value: 'down' }))
        .addStringOption(opt => opt
            .setName('per')
            .setDescription('Average per message instead of a total (default: no)')
            .addChoices(
                { name: 'Per message with a reaction', value: 'messages' },
                { name: 'Per message with an upvote or downvote', value: 'voted' }))
        .addBooleanOption(opt => opt
            .setName('cumulative')
            .setDescription('Running total instead of per month (default: yes)'))
        .addUserOption(opt => opt
            .setName('user')
            .setDescription("Only count this person's messages"))
        .addUserOption(opt => opt
            .setName('user2')
            .setDescription('Chart a second person on the same plot to compare'))
        .addBooleanOption(opt => opt
            .setName('average')
            .setDescription('With a person chosen, draw the average user as a dashed line (default: yes)')), CHART_PERIODS)),
    addWindowOptions(addFilterOptions(new SlashCommandBuilder()
        .setName('emojigraph')
        .setDescription('Chart how often the most used emojis are used over time')
        .setContexts(InteractionContextType.Guild)
        .addUserOption(opt => opt
            .setName('user')
            .setDescription('Chart this person (default: you)'))
        .addBooleanOption(opt => opt
            .setName('server')
            .setDescription('Chart the whole server instead of a person'))
        .addStringOption(opt => opt
            .setName('type')
            .setDescription('For a person: emojis they gave (default) or received')
            .addChoices({ name: 'Given', value: 'given' }, { name: 'Received', value: 'received' }))
        .addStringOption(opt => opt
            .setName('exclude')
            .setDescription('Emojis to leave out, separated by spaces (names or the emojis themselves)'))
        .addIntegerOption(opt => opt
            .setName('count')
            .setDescription(`How many emojis to chart (default: ${EMOJI_GRAPH_MAX})`)
            .setMinValue(1)
            .setMaxValue(EMOJI_GRAPH_MAX))
        .addBooleanOption(opt => opt
            .setName('cumulative')
            .setDescription('Running total instead of per month (default: no)')), CHART_PERIODS)),
    addFilterOptions(new SlashCommandBuilder()
        .setName('votes')
        .setDescription('Rank people and messages by upvotes and downvotes')
        .setContexts(InteractionContextType.Guild)
        .addStringOption(opt => opt
            .setName('view')
            .setDescription('What to rank')
            .setRequired(true)
            .addChoices(
                { name: 'Net score received', value: 'net' },
                { name: 'Approval (best)', value: 'approval' },
                { name: 'Harshest voters', value: 'harshest' },
                { name: 'Kindest voters', value: 'kindest' },
                { name: 'Best messages by net score', value: 'bestmessages' },
                { name: 'Worst messages by net score', value: 'worstmessages' }))),
    addFilterOptions(new SlashCommandBuilder()
        .setName('channels')
        .setDescription('Rank channels by votes, or see one channel in detail')
        .setContexts(InteractionContextType.Guild)
        .addStringOption(opt => opt
            .setName('sort')
            .setDescription('What to rank channels by (default: net score)')
            .addChoices(...CHANNEL_SORT_CHOICES)),
        undefined, 'Show this one channel in detail instead of ranking them all'),
    addFilterOptions(new SlashCommandBuilder()
        .setName('emoji')
        .setDescription('Everything about how one emoji is used as a reaction')
        .setContexts(InteractionContextType.Guild)
        .addStringOption(emojiOption('The reaction to analyse'))
        .addBooleanOption(opt => opt
            .setName('cumulative')
            .setDescription('Chart a running total instead of per month (default: no)'))),
    new SlashCommandBuilder()
        .setName('featured')
        .setDescription('Show the most upvoted message from this day in the past')
        .setContexts(InteractionContextType.Guild)
        .addStringOption(opt => opt
            .setName('ago')
            .setDescription('How long ago (default: 1 year)')
            .addChoices(...FEATURED_AGO.map(value => ({ name: `${value} ago`, value }))))
        .addStringOption(opt => opt
            .setName('emoji')
            .setDescription('The reaction to rank by (default: upvote)')
            .setAutocomplete(true))
        .addStringOption(opt => opt
            .setName('date')
            .setDescription('An exact day instead, like 2024-03-15'))
        .addChannelOption(opt => opt
            .setName('channel')
            .setDescription('Only feature a message from this channel (default: all)')
            .addChannelTypes(...SCANNED_CHANNEL_TYPES))
];
const COMMAND_NAMES = commands.map(c => c.name);

// Custom emojis are keyed by lowercase name, so every upload of an emoji with the same name counts together; standard emojis by the character
// label is what autocomplete shows. Standard emojis can be given a name to search by, as "skull:💀".
function parseEmoji(text) {
    const trimmed = text.trim();
    const custom = trimmed.match(/^<?(?:(a):)?:?(\w+):(\d+)>?$/);
    if (custom) {
        const [, animated, name, id] = custom;
        return { key: name.toLowerCase(), name, id, label: name, display: `<${animated ? 'a' : ''}:${name}:${id}>` };
    }
    const named = trimmed.match(/^(\w+):(.+)$/u);
    if (named) {
        const [, name, emoji] = named;
        return { key: emoji, name, id: null, label: `${emoji} ${name}`, display: emoji };
    }
    return { key: trimmed, name: trimmed, id: null, label: trimmed, display: trimmed };
}

const formatDuration = (ms) => {
    const mins = Math.round(ms / 60_000);
    return mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`;
};

// Repost bots (e.g. one that reposts links with better embeds) post on someone else's behalf. Each config
// entry names the bot (username or user ID) and how its messages start, where {username} marks the
// original poster's username and {displayname} marks text to skip, e.g. "{username} ({displayname}) posted:".
// A bot whose wording has changed over time can list several "formats"; they're tried in order and the
// first one naming a real member wins. A format can be limited to messages posted "before" or "after" a
// date (YYYY-MM-DD) if its wording could be mistaken for another's.
function compileFormat(format) {
    if (!format?.includes('{username}')) throw new Error(`repostBots format "${format}" needs {username}`);
    const pattern = format.split(/(\{username\}|\{displayname\})/).map(part =>
        // Anything but brackets: pre-2023 usernames could contain spaces and quotes
        part === '{username}' ? '(?<username>[^()]+?)'
            : part === '{displayname}' ? '.*?'
                : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('');
    return new RegExp('^' + pattern, 'i');
}

function parseDate(date) {
    if (date === undefined) return null;
    const ms = Date.parse(date);
    if (Number.isNaN(ms)) throw new Error(`repostBots date "${date}" isn't a valid YYYY-MM-DD date`);
    return ms;
}

function parseRepostBots(entries) {
    return entries.map(({ bot, format, formats = format ? [format] : [] }) => {
        if (!bot || !formats.length) throw new Error('each repostBots entry needs a "bot" and a "format" or "formats"');
        return {
            bot: String(bot).toLowerCase(),
            formats: formats.map(f => typeof f === 'string'
                ? { regex: compileFormat(f), before: null, after: null }
                : { regex: compileFormat(f.format), before: parseDate(f.before), after: parseDate(f.after) })
        };
    });
}

// The upvote and downvote emojis, each a custom emoji given as name:id. Unlike the leaderboards they match
// the exact emoji, not every upload sharing its name, because other servers have emojis with the same names
function parseVoteEmojis(entry) {
    if (!entry) return null;
    const [up, down] = ['up', 'down'].map(side => {
        const emoji = parseEmoji(String(entry[side] ?? ''));
        if (!emoji.id) throw new Error(`voteEmojis "${side}" needs a custom emoji as name:id`);
        return emoji;
    });
    return { up, down };
}

// Reads the repost bot setup straight from the file, for app.js to decide its gateway intents at startup
function configuredRepostBots() {
    try {
        return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')).repostBots ?? [];
    } catch {
        return [];
    }
}

// extraCommands: other modules' slash commands, registered together with these since registering replaces the whole list
module.exports = function setupLeaderboard(client, log, extraCommands = []) {
    let config = {
        mtime: 0, listed: [], allServerEmojis: false, repostBots: [], usernameMap: new Map(), repostSetup: '[]', voteEmojis: null,
        featured: [], timezone: null, lastError: null
    };

    // Re-read the config whenever the file changes, so edits apply without a restart
    function loadConfig() {
        try {
            const { mtimeMs } = fs.statSync(CONFIG_PATH);
            if (mtimeMs !== config.mtime) {
                const {
                    emojis = [], allServerEmojis = false, repostBots = [], usernameMap = {}, voteEmojis = null, featured = null, timezone = null
                } = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
                const hasMap = Object.keys(usernameMap).length > 0;
                config = {
                    mtime: mtimeMs,
                    listed: emojis.map(parseEmoji),
                    allServerEmojis: allServerEmojis === true,
                    repostBots: parseRepostBots(repostBots),
                    // Old usernames shown in reposts -> the person's current username or user ID
                    usernameMap: new Map(Object.entries(usernameMap).map(([from, to]) => [from.toLowerCase(), String(to).toLowerCase()])),
                    // Compared with the setup history was last scanned with, to know when to rescan
                    repostSetup: JSON.stringify(hasMap ? { repostBots, usernameMap } : repostBots),
                    voteEmojis: parseVoteEmojis(voteEmojis),
                    featured: parseFeatured(featured),
                    timezone: parseTimezone(timezone),
                    lastError: null
                };
                const listed = config.listed.map(e => e.name).join(', ');
                log.info('Leaderboard tracking: ' + (config.allServerEmojis
                    ? 'all server emojis' + (listed ? ` + ${listed}` : '')
                    : listed || '(none)'));
                if (repostBots.length) log.info(`Repost bots: ${repostBots.map(b => b.bot).join(', ')}`);
                for (const f of config.featured) {
                    const at = `${Math.floor(f.minute / 60)}:${String(f.minute % 60).padStart(2, '0')}`;
                    log.info(`Featured post: #${f.channel} at ${at} (${config.timezone ?? 'bot machine time'}), `
                        + `${f.emoji ?? 'upvote'} from ${f.ago.label} ago` + (f.from ? ` in #${f.from}` : ''));
                }
            }
        } catch (err) {
            if (err.message !== config.lastError) {
                log.error(`Could not read ${path.basename(CONFIG_PATH)}: ${err.message}`);
                config.lastError = err.message;
            }
        }
        return config;
    }

    // The emojis tracked in a server: those listed in the config, plus with allServerEmojis every custom
    // emoji the server has. Listing a server emoji too is harmless; listing one from another server
    // (used with Nitro) still tracks it.
    function getTracked(guild) {
        const { listed, allServerEmojis } = loadConfig();
        if (!allServerEmojis || !guild) return listed;
        const fromServer = [...guild.emojis.cache.values()]
            .filter(e => e.name)
            .sort((a, b) => a.name.localeCompare(b.name))
            .map(e => ({ key: e.name.toLowerCase(), name: e.name, label: e.name, display: e.toString() }));
        const tracked = new Map();
        for (const e of [...fromServer, ...listed]) {
            if (!tracked.has(e.key)) tracked.set(e.key, e);
        }
        return [...tracked.values()];
    }

    // Set once the member list is loaded, which matching repost bot usernames needs
    let membersLoaded = false;
    let warnedRestartNeeded = false;
    // Usernames from repost bot messages that matched no member, so each is only logged once
    const unmatchedUsernames = new Set();

    // Who gets credit for a message: its author, or for a repost bot's message the member it names.
    // Returns null for other bots' messages, and for reposts whose poster isn't a member (e.g. they left,
    // or changed username since).
    function creditedAuthor(message) {
        if (!message.author.bot) return message.author.id;
        const names = [message.author.id, message.author.username, message.author.globalName]
            .filter(Boolean).map(n => n.toLowerCase());
        const { repostBots, usernameMap } = loadConfig();
        const bot = repostBots.find(b => names.includes(b.bot));
        if (!bot || !message.content) return null;

        // Try each format that applies to when the message was posted; the first naming a member wins
        const posted = createdAt(message.id);
        const tried = [];
        for (const { regex, before, after } of bot.formats) {
            if ((before !== null && posted >= before) || (after !== null && posted < after)) continue;
            const username = message.content.match(regex)?.groups.username;
            if (!username) continue;
            // Reposts from before Discord's 2023 username change may show an old name#1234 tag
            const name = username.toLowerCase().replace(/#\d{4}$/, '');
            if (!tried.includes(name)) tried.push(name);
            // usernameMap points old usernames at someone's current username or user ID
            const target = usernameMap.get(name) ?? name;
            const member = message.guild?.members.cache.get(target)
                ?? message.guild?.members.cache.find(m => m.user.username.toLowerCase() === target);
            if (member) return member.id;
        }

        const key = tried.join(' / ');
        if (key && !unmatchedUsernames.has(key)) {
            unmatchedUsernames.add(key);
            log.warn(`Repost bot: no member with the username ${tried.map(n => `"${n}"`).join(' or ')}, `
                + 'so their reposts aren\'t counted (add the old name to usernameMap if they changed username)');
        }
        return null;
    }

    const db = openDatabase(DB_PATH);

    let lastTick = Date.now();
    setInterval(() => {
        const stalled = Date.now() - lastTick - 1000;
        if (stalled > 1000) log.warn(`Bot was unresponsive for ${stalled}ms`);
        lastTick = Date.now();
    }, 1000).unref();
    db.resetFailedLookups();

    // ---- Live tracking ----

    async function onReaction(reaction, user, added) {
        const message = reaction.message;
        if (!message.guildId) return;

        try {
            if (user.partial) user = await user.fetch();
            db.upsertUser(user.id, user.bot);
            const isMe = user.id === client.user.id;

            if (db.hasMessage(message.id)) {
                if (added) db.addReactor(message.id, reaction.emoji, user.id, isMe);
                else db.removeReactor(message.id, reaction.emoji, user.id, isMe);
                return;
            }

            // A message with no stored reactions: if it isn't scanned yet the scan will pick it up,
            // otherwise this is its first reaction, so store it now
            if (!added) return;
            const full = message.partial ? await message.fetch() : message;
            const authorId = creditedAuthor(full);
            if (!authorId) return;

            db.transaction(() => {
                db.storeMessage(full, authorId);
                db.markSoleReactor(full.id, reaction.emoji, user.id);
            });

            // If the message already had reactions the bot missed (e.g. while restarting), look up who
            // reacted now rather than waiting behind a long background lookup job
            const tracked = new Set(getTracked(full.guild).map(e => e.key));
            for (const row of db.pendingForMessage(full.id).filter(r => tracked.has(r.match_key))) {
                const users = await withRetry('Who-reacted lookup', () => fetchAllReactors(full.channelId, row));
                db.setReactors(row.message_id, row.emoji, users);
            }
        } catch (err) {
            log.error(`Leaderboard reaction update failed: ${err.message}`);
        }
    }

    // Wraps event handlers so a database or Discord error is logged instead of crashing the bot
    const safely = (name, fn) => (...args) => {
        try {
            fn(...args);
        } catch (err) {
            log.error(`Leaderboard ${name} failed: ${err.message}`);
        }
    };

    client.on(Events.MessageReactionAdd, (reaction, user) => onReaction(reaction, user, true));
    client.on(Events.MessageReactionRemove, (reaction, user) => onReaction(reaction, user, false));
    client.on(Events.MessageReactionRemoveAll, safely('remove all', (message) => db.deleteMessage(message.id)));
    client.on(Events.MessageReactionRemoveEmoji, safely('remove emoji',
        (reaction) => db.removeEmoji(reaction.message.id, reaction.emoji)));

    // Deleted messages drop off the leaderboard
    client.on(Events.MessageDelete, safely('message delete', (message) => db.deleteMessage(message.id)));
    client.on(Events.MessageBulkDelete, safely('bulk delete',
        (messages) => db.transaction(() => messages.forEach(m => db.deleteMessage(m.id)))));

    // Link previews often appear a moment after a message is posted
    client.on(Events.MessageUpdate, safely('message update', (_, message) => {
        if (hasMedia(message) && db.hasMessage(message.id)) db.setMedia(message.id);
    }));

    // Network failures and Discord server errors (5xx) are temporary, e.g. the internet dropping out.
    // Real API errors (4xx) have a status below 500 and are not retried here.
    const isTemporary = (err) => err.status === undefined || err.status >= 500;
    let lastOutageLog = 0;

    // Retries temporary failures with a growing wait (15s up to 5 minutes), so an outage pauses
    // the scan instead of skipping everything it would have checked in the meantime
    async function withRetry(label, fn) {
        let wait = 0;
        while (true) {
            try {
                return await fn();
            } catch (err) {
                if (!isTemporary(err)) throw err;
                wait = Math.min(wait ? wait * 2 : 15_000, 300_000);
                if (Date.now() - lastOutageLog > 60_000) {
                    lastOutageLog = Date.now();
                    log.warn(`${label}: can't reach Discord (${err.message}), retrying in ${wait / 1000}s`);
                }
                await new Promise(resolve => setTimeout(resolve, wait));
            }
        }
    }

    // ---- Phase 1: store every message that has reactions ----

    async function scanMessages(guild, channels) {
        let scanned = 0;
        let ok = true;
        const started = Date.now();
        const queue = [...channels];
        const active = new Set();
        let finished = 0;

        const progress = setInterval(() => {
            log.info(`Message scan: ${guild.name} - ${finished}/${channels.length} channels done, `
                + `scanning ${[...active].map(c => '#' + c.name).join(', ')}, `
                + `${scanned} messages scanned, ${formatDuration(Date.now() - started)} elapsed`);
        }, 60_000);

        async function scanChannel(channel) {
            let { before } = db.channelScan(channel.id);
            while (true) {
                const batch = await withRetry('Message scan',
                    () => channel.messages.fetch({ limit: 100, before: before ?? undefined }));
                scanned += batch.size;
                const done = batch.size < 100;
                before = batch.lastKey() ?? before;
                // Stored together with the position, so a restart never skips or repeats a batch
                const saveStarted = Date.now();
                db.transaction(() => {
                    for (const message of batch.values()) {
                        if (!message.reactions.cache.size) continue;
                        const authorId = creditedAuthor(message);
                        if (authorId) db.storeMessage(message, authorId);
                        // A repost credited under an earlier repost bot setup that no longer matches anyone
                        else if (message.author.bot) db.deleteMessage(message.id);
                    }
                    db.saveChannelScan(channel.id, guild.id, before, done);
                });
                const saveMs = Date.now() - saveStarted;
                if (saveMs > 500) log.warn(`Message scan: saving a batch from #${channel.name} took ${saveMs}ms`);
                if (done) return;
            }
        }

        // Discord rate limits each channel separately, so scanning several at once is much faster
        async function worker() {
            for (let channel = queue.shift(); channel; channel = queue.shift()) {
                active.add(channel);
                try {
                    await scanChannel(channel);
                } catch (err) {
                    ok = false;
                    log.error(`Message scan: failed scanning #${channel.name}: ${err.message}`);
                }
                active.delete(channel);
                finished++;
            }
        }

        try {
            await Promise.all(Array.from({ length: SCAN_CONCURRENCY }, worker));
        } finally {
            clearInterval(progress);
        }

        log.info(`Message scan: scanned ${scanned} messages in ${channels.length} channel(s) of ${guild.name} `
            + `in ${formatDuration(Date.now() - started)}`);
        return ok;
    }

    // ---- Phase 2: look up who reacted, for tracked emojis ----

    async function fetchAllReactors(channelId, { message_id, emoji, emoji_name }) {
        const isCustom = /^\d+$/.test(emoji);
        const param = encodeURIComponent(isCustom ? `${emoji_name || '_'}:${emoji}` : emoji);
        const users = [];
        let after;
        while (true) {
            const query = new URLSearchParams({ limit: '100' });
            if (after) query.set('after', after);
            const page = await client.rest.get(Routes.channelMessageReaction(channelId, message_id, param), { query });
            users.push(...page);
            if (page.length < 100) return users;
            after = page.at(-1).id;
        }
    }

    async function lookupReactors(guild, keys) {
        const channels = db.pendingChannels(guild.id, keys);
        const total = channels.reduce((sum, c) => sum + c.n, 0);
        if (!total) return;

        const channelName = (id) => '#' + (guild.channels.cache.get(id)?.name ?? id);
        log.info(`Who-reacted lookup: ${total} reactions to check in ${channels.length} channel(s) of ${guild.name}`);

        let done = 0;
        let failed = 0;
        const started = Date.now();
        const queue = channels.map(c => c.channel_id);
        const active = new Set();

        const progress = setInterval(() => {
            const elapsed = Date.now() - started;
            const eta = done ? formatDuration((total - done) * elapsed / done) : 'unknown';
            log.info(`Who-reacted lookup: ${guild.name} - ${done}/${total} (${Math.floor(done / total * 100)}%), `
                + `checking ${[...active].map(channelName).join(', ')}, `
                + `${formatDuration(elapsed)} elapsed, about ${eta} left`);
        }, 60_000);

        async function lookupChannel(channelId) {
            while (true) {
                const rows = db.pendingInChannel(channelId, keys, 100);
                if (!rows.length) return;
                for (const row of rows) {
                    try {
                        db.setReactors(row.message_id, row.emoji, await withRetry('Who-reacted lookup', () => fetchAllReactors(channelId, row)));
                    } catch (err) {
                        // 10008 = Unknown Message: it was deleted
                        if (err.code === 10008) {
                            db.deleteMessage(row.message_id);
                        } else {
                            db.markLookupFailed(row.message_id, row.emoji);
                            if (++failed <= 5) log.warn(`Who-reacted lookup failed in ${channelName(channelId)}: ${err.message}`);
                        }
                    }
                    done++;
                }
            }
        }

        async function worker() {
            for (let channelId = queue.shift(); channelId; channelId = queue.shift()) {
                active.add(channelId);
                await lookupChannel(channelId);
                active.delete(channelId);
            }
        }

        try {
            await Promise.all(Array.from({ length: SCAN_CONCURRENCY }, worker));
        } finally {
            clearInterval(progress);
        }

        log.info(`Who-reacted lookup: finished ${done} reactions in ${guild.name} in ${formatDuration(Date.now() - started)}`
            + (failed ? ` (${failed} failed, retried on next start)` : ''));
    }

    // ---- Scan orchestration ----

    let scanRunning = false;
    let scanQueued = false;
    const scanningGuilds = new Set();

    // Scans any readable channel that hasn't been scanned yet (new, or newly readable), then looks up
    // who reacted for any tracked emoji that still needs it
    async function runScans() {
        if (scanRunning) {
            scanQueued = true;
            return;
        }
        scanRunning = true;

        try {
            do {
                scanQueued = false;

                // Bot messages were skipped by earlier scans, so a new or changed repost bot setup needs the
                // message history read again to find their reposts. Stored data is kept.
                const { repostBots, repostSetup } = loadConfig();
                if ((db.getSetting('repostBots') ?? '[]') !== repostSetup) {
                    if (!repostBots.length) {
                        // Nothing new to find. Reposts already stored stay credited.
                        db.setSetting('repostBots', repostSetup);
                    } else if (!membersLoaded) {
                        if (!warnedRestartNeeded) log.warn('Repost bot setup changed: restart the bot to apply it');
                        warnedRestartNeeded = true;
                    } else {
                        log.info('Repost bot setup changed: rescanning message history to find their reposts');
                        db.restartChannelScans();
                        db.setSetting('repostBots', repostSetup);
                    }
                }

                for (const guild of client.guilds.cache.values()) {
                    const textChannels = [...guild.channels.cache.values()]
                        .filter(c => SCANNED_CHANNEL_TYPES.includes(c.type));
                    const readable = textChannels.filter(c => c.permissionsFor(guild.members.me).has(READ_PERMS));
                    const toScan = readable.filter(c => !db.channelScan(c.id).done);

                    if (toScan.length) {
                        const unreadable = textChannels.filter(c => !readable.includes(c));
                        if (unreadable.length) {
                            log.warn(`Message scan: no access to ${unreadable.map(c => '#' + c.name).join(', ')} in ${guild.name}`);
                        }
                        log.info(`Message scan: scanning ${toScan.length} channel(s) of ${guild.name}: `
                            + toScan.map(c => '#' + c.name).join(', '));
                        scanningGuilds.add(guild.id);
                        try {
                            await scanMessages(guild, toScan);
                        } finally {
                            scanningGuilds.delete(guild.id);
                        }
                        // The scan changed how often each emoji is used
                        await refreshUsage();
                    }

                    // Most used emojis are looked up first, so the leaderboards people actually use become
                    // exact soonest
                    const used = emojiUsage(guild.id);
                    const keys = getTracked(guild).map(e => e.key)
                        .sort((a, b) => (used.get(b) ?? 0) - (used.get(a) ?? 0));
                    if (keys.length) await lookupReactors(guild, keys);
                }
            } while (scanQueued);
        } catch (err) {
            log.error(`Scan failed: ${err.message}`);
        } finally {
            scanRunning = false;
        }
    }


    // New emojis in the config, new channels, or permission changes that may let the bot read more channels
    fs.watchFile(CONFIG_PATH, { interval: 2000 }, () => runScans());
    client.on(Events.GuildCreate, () => runScans());
    // With allServerEmojis, newly uploaded or renamed emojis start being tracked
    client.on(Events.GuildEmojiCreate, () => runScans());
    client.on(Events.GuildEmojiUpdate, () => runScans());
    client.on(Events.ChannelCreate, () => runScans());
    client.on(Events.ChannelUpdate, () => runScans());
    client.on(Events.GuildRoleUpdate, () => runScans());
    client.on(Events.GuildMemberUpdate, (_, member) => {
        if (member.id === client.user.id) runScans();
    });

    client.once(Events.ClientReady, async () => {
        try {
            await client.application.commands.set([...commands, ...extraCommands].map(c => c.toJSON()));
            log.info('Leaderboard slash commands registered');
        } catch (err) {
            log.error(`Failed to register slash commands: ${err.message}`);
        }
        // Matching repost bot usernames to members needs the full member list
        if (loadConfig().repostBots.length) {
            try {
                await Promise.all(client.guilds.cache.map(guild => guild.members.fetch()));
                membersLoaded = true;
            } catch (err) {
                log.error(`Could not load the member list for repost bots: ${err.message}`);
            }
        }
        // Usage totals decide the lookup order, so get them before the first scan
        await refreshUsage();
        // The first /profile or /votes shouldn't pay for adding up every vote
        const vote = loadConfig().voteEmojis;
        if (vote) {
            for (const guild of client.guilds.cache.values()) {
                votingHabits(guild.id, { channelId: null, media: null, since: null }, vote)
                    .catch(err => log.error(`Voting habits lookup failed: ${err.message}`));
            }
        }
        runScans();
    });

    // ---- /leaderboard and /topmessages ----

    // How often each emoji is used per server, for ordering autocomplete. Adding up every stored reaction
    // takes a while, so it runs in the background and autocomplete uses the last totals in the meantime.
    const USAGE_REFRESH_MS = 10 * 60_000;
    let usage = { at: 0, byGuild: new Map(), refreshing: null };

    // Returns a promise for callers that need the totals before carrying on
    function refreshUsage() {
        if (usage.refreshing) return usage.refreshing;
        usage.refreshing = usageInBackground(DB_PATH, [...client.guilds.cache.keys()])
            .then(byGuild => { usage = { at: Date.now(), byGuild, refreshing: null }; })
            .catch(err => {
                // Wait the usual interval before trying again rather than retrying on every keystroke
                usage = { ...usage, at: Date.now(), refreshing: null };
                log.error(`Emoji usage count failed: ${err.message}`);
            });
        return usage.refreshing;
    }

    function emojiUsage(guildId) {
        if (Date.now() - usage.at > USAGE_REFRESH_MS) refreshUsage();
        return usage.byGuild.get(guildId) ?? new Map();
    }

    function resolveEmoji(input, tracked) {
        const name = input.trim().replace(/^:|:$/g, '').toLowerCase();
        return tracked.find(e => e.key === parseEmoji(input).key)
            ?? tracked.find(e => e.name.toLowerCase() === name);
    }

    function readFilters(interaction) {
        const channel = interaction.options.getChannel('channel');
        const content = interaction.options.getString('content') ?? 'all';
        const period = PERIODS[interaction.options.getString('period')];
        return {
            channelId: channel?.id ?? null,
            media: content === 'media' ? 1 : content === 'text' ? 0 : null,
            since: period ? Date.now() - period.ms : null,
            labels: [
                channel && `#${channel.name}`,
                content === 'media' && 'Media only',
                content === 'text' && 'Text only',
                period?.label
            ]
        };
    }

    const title = (emoji, name, labels) => [`${emoji.display} ${name}`, ...labels].filter(Boolean).join(' · ');

    function leaderboardEmbed(interaction, emoji, f) {
        const type = interaction.options.getString('type') ?? 'received';
        const ranked = db.leaderboard(type, interaction.guildId, emoji.key, f.channelId, f.media, f.since);
        const top = ranked.slice(0, TOP_N);

        const myIndex = ranked.findIndex(r => r.user_id === interaction.user.id);
        const verb = type === 'given' ? 'given' : 'received';
        const myRank = myIndex === -1
            ? `**Your rank:** none yet, you haven't ${verb} any ${emoji.display}`
            : `**Your rank:** #${myIndex + 1} of ${ranked.length} — ${ranked[myIndex].total}`;

        return new EmbedBuilder()
            .setTitle(title(emoji, 'Leaderboard', [type === 'given' ? 'Given' : 'Received', ...f.labels]))
            .setDescription(top.length
                ? top.map((r, i) => `**${i + 1}.** <@${r.user_id}> — ${r.total}`).join('\n') + '\n\n' + myRank
                : 'No reactions counted yet.');
    }

    async function replyProfile(interaction) {
        // A profile adds up everything one person has received and given, which can take a few seconds on
        // a big server. Discord drops replies after 3 seconds unless told the bot is working on it.
        await interaction.deferReply();
        const user = interaction.options.getUser('user') ?? interaction.user;
        const member = interaction.options.getMember('user') ?? (user.id === interaction.user.id ? interaction.member : null);
        const name = member?.displayName ?? user.globalName ?? user.username;
        const f = readFilters(interaction);
        const tracked = getTracked(interaction.guild);
        const keys = tracked.map(e => e.key);
        const display = new Map(tracked.map(e => [e.key, e.display]));
        // If the habits lookup fails the profile still shows, minus the biggest hater
        const vote = loadConfig().voteEmojis;
        const [{ received, given, fans }, habits] = await Promise.all([
            profileInBackground(DB_PATH, interaction.guildId, user.id, keys, f.channelId, f.media, f.since, vote),
            (vote ? votingHabits(interaction.guildId, f, vote) : Promise.resolve([]))
                .then(rows => new Map(rows.map(r => [r.user_id, r])))
                .catch(err => {
                    log.error(`Voting habits lookup failed: ${err.message}`);
                    return new Map();
                })
        ]);

        // received has one row per message per emoji, so add them up three ways
        const byEmoji = new Map();
        const byMessage = new Map();
        const byChannel = new Map();
        for (const r of received) {
            byEmoji.set(r.match_key, (byEmoji.get(r.match_key) ?? 0) + r.total);
            const msg = byMessage.get(r.id) ?? { channelId: r.channel_id, total: 0 };
            msg.total += r.total;
            byMessage.set(r.id, msg);
            byChannel.set(r.channel_id, (byChannel.get(r.channel_id) ?? 0) + r.total);
        }
        const sum = (values) => [...values].reduce((a, b) => a + b, 0);
        const receivedTotal = sum(byEmoji.values());
        const givenTotal = sum(given.map(g => g.total));
        const most = (map) => [...map].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0];
        const n = (x) => x.toLocaleString('en-US');

        const topEmojis = (pairs) => pairs.slice(0, 5).map(([key, total]) => `${display.get(key) ?? key} ${n(total)}`).join(' · ');
        const receivedSorted = [...byEmoji].sort((a, b) => b[1] - a[1]);
        const givenSorted = given.map(g => [g.match_key, g.total]);

        const embed = new EmbedBuilder()
            .setTitle(title({ display: '👤' }, `Profile · ${name}`, f.labels))
            .setThumbnail(user.displayAvatarURL({ size: 128 }))
            .addFields(
                { name: 'Received', value: receivedTotal ? `**${n(receivedTotal)}**\n${topEmojis(receivedSorted)}` : 'None yet', inline: true },
                { name: 'Given', value: givenTotal ? `**${n(givenTotal)}**\n${topEmojis(givenSorted)}` : 'None yet', inline: true }
            );

        if (receivedTotal && givenTotal) {
            embed.addFields({ name: 'Ratio', value: `Gives ${(givenTotal / receivedTotal).toFixed(2)} for every 1 received` });
        }
        const topMessage = most(new Map([...byMessage].map(([id, m]) => [id, m.total])));
        if (topMessage) {
            const [id, total] = topMessage;
            const channelId = byMessage.get(id).channelId;
            const channelName = interaction.guild?.channels.cache.get(channelId)?.name ?? 'message';
            embed.addFields({
                name: 'Most reacted message',
                value: `${n(total)} · [#${channelName}](https://discord.com/channels/${interaction.guildId}/${channelId}/${id}) · `
                    + `<t:${Math.floor(createdAt(id) / 1000)}:d>`
            });
        }
        const topChannel = most(byChannel);
        if (topChannel) {
            embed.addFields({ name: 'Top channel', value: `<#${topChannel[0]}> · ${n(topChannel[1])} received` });
        }

        // Who votes on this person's messages. Each heading has two facts: who does it the most, and who
        // does it far more than they usually vote, which tells a pattern from someone who votes on everything.
        // A top pick with fewer than a handful of votes in total is shown after the first pick with enough
        const topVoter = (isUp) => fans.filter(r => !!r.is_up === isUp).sort((a, b) => b.total - a.total)[0];
        function voterField(name, kind, most, ranked, totalOf, minTotal, label, describe) {
            const { top, qualified } = pickTop(ranked.filter(r => r.lift > 1), totalOf, minTotal);
            const lines = [];
            if (most) lines.push(`Most ${kind}s: <@${most.user_id}> · ${n(most.total)}`);
            if (qualified) lines.push(`${label}: <@${qualified.userId}> · ${describe(qualified)}`);
            if (top && top !== qualified) {
                lines.push(`${qualified ? 'Also' : label}: <@${top.userId}> · ${describe(top)} `
                    + `(only ${n(totalOf(top))} ${kind}s in total)`);
            }
            if (lines.length) embed.addFields({ name, value: lines.join('\n'), inline: true });
        }
        voterField('Biggest fan', 'upvote', topVoter(true), rankFans(fans, habits), r => r.totalUp, MIN_FAN_TOTAL_UPVOTES, 'Most devoted',
            r => `${n(r.up)} upvotes, ${(r.share * 100).toFixed(0)}% of all they give (${r.lift.toFixed(1)}x the usual)`);
        voterField('Biggest hater', 'downvote', topVoter(false), rankHaters(fans, habits), r => r.totalDown, MIN_HATER_TOTAL_DOWNVOTES, 'Targets you most',
            r => `${n(r.down)} downvotes, ${r.lift.toFixed(1)}x their usual rate`);

        if (scanningGuilds.has(interaction.guildId) || db.hasPendingAny(interaction.guildId, keys)) {
            embed.setFooter({ text: 'Still counting older messages, totals may change.' });
        }
        await interaction.editReply({ embeds: [embed], allowedMentions: { parse: [] } });
    }

    // ---- vote charts and rankings ----

    // Everyone's up and down votes given, which takes a few seconds to add up. Kept for a while per filter
    // combination, but not with a period filter: its start moves with the clock, so it would never be reused
    const habitsCache = new Map();

    function votingHabits(guildId, f, vote) {
        const run = () => votingHabitsInBackground(DB_PATH, guildId, vote, f.channelId, f.media, f.since);
        if (f.since !== null) return run();
        const key = `${guildId}|${vote.up.id}|${vote.down.id}|${f.channelId}|${f.media}`;
        const hit = habitsCache.get(key);
        if (hit && Date.now() - hit.at < HABITS_REFRESH_MS) return hit.promise;
        const promise = run().catch(err => {
            habitsCache.delete(key);
            throw err;
        });
        habitsCache.set(key, { at: Date.now(), promise });
        return promise;
    }

    // option is which user option the person came from, since /votegraph has two. Someone who is not
    // from an option is the caller
    const nameOf = (interaction, user, option = 'user') =>
        interaction.options.getMember(option)?.displayName
        ?? (user.id === interaction.user.id ? interaction.member?.displayName : null)
        ?? user.globalName ?? user.username;

    // The vote emojis from the config. Replies and returns null when they are not set up, so callers return
    async function requireVotes(interaction) {
        const vote = loadConfig().voteEmojis;
        if (!vote) {
            await interaction.reply({
                content: 'The vote emojis are not set up. Add "voteEmojis" to the leaderboard config.',
                flags: MessageFlags.Ephemeral
            });
        }
        return vote;
    }

    const isScanning = (guildId, keys) => scanningGuilds.has(guildId) || db.hasPendingAny(guildId, keys);

    // Reactions are placed on messages, so charts are by when the message was posted, not when it was
    // reacted to. extras: { description, fields, thumbnail } for replies with more than the chart, and a
    // null png leaves the chart out
    async function sendChart(interaction, png, heading, extraFooter, keys, extras = {}) {
        const embed = new EmbedBuilder()
            .setTitle(heading)
            .setFooter({
                text: [
                    'By when each message was posted, not when it was reacted to',
                    extraFooter,
                    isScanning(interaction.guildId, keys) && 'Still counting older messages, totals may change.'
                ].filter(Boolean).join(' · ')
            });
        if (extras.description) embed.setDescription(extras.description);
        if (extras.thumbnail) embed.setThumbnail(extras.thumbnail);
        if (extras.fields) embed.addFields(extras.fields);
        if (png) embed.setImage('attachment://chart.png');
        await interaction.editReply({
            embeds: [embed],
            files: png ? [new AttachmentBuilder(png, { name: 'chart.png' })] : [],
            allowedMentions: { parse: [] }
        });
    }

    // The from and to options as YYYY-MM, or replies and returns null when one isn't a date or they are
    // the wrong way round
    async function readWindow(interaction) {
        const given = (name) => interaction.options.getString(name);
        const from = given('from') === null ? null : parseMonth(given('from'), false);
        const to = given('to') === null ? null : parseMonth(given('to'), true);
        const bad = (given('from') !== null && !from) || (given('to') !== null && !to) || (from && to && from > to);
        if (bad) {
            await interaction.reply({
                content: 'Dates need to look like 2024 or 2024-03, and "from" cannot be after "to".',
                flags: MessageFlags.Ephemeral
            });
            return null;
        }
        return { from, to, label: from || to ? `${from ?? 'start'} to ${to ?? 'now'}` : null };
    }

    // What "per" divides by, as it reads in a title
    const PER_LABELS = { messages: 'message with a reaction', voted: 'message with a vote' };

    const VOTE_MODES = {
        up: { label: 'Upvotes', pick: r => r.up },
        down: { label: 'Downvotes', pick: r => r.down },
        score: { label: 'Score', pick: r => r.up - r.down }
    };

    async function replyVoteGraph(interaction) {
        const vote = await requireVotes(interaction);
        if (!vote) return;
        const window = await readWindow(interaction);
        if (!window) return;
        await interaction.deferReply();
        const modeKey = interaction.options.getString('mode') ?? 'score';
        const mode = VOTE_MODES[modeKey];
        const per = interaction.options.getString('per');
        const cumulative = interaction.options.getBoolean('cumulative') ?? true;
        // One or two people, the same person twice counted once
        const users = [['user', interaction.options.getUser('user')], ['user2', interaction.options.getUser('user2')]]
            .filter(([, person], i, all) => person && all.findIndex(([, other]) => other?.id === person.id) === i);
        const showAverage = users.length > 0 && (interaction.options.getBoolean('average') ?? true);
        const f = readFilters(interaction);
        // Cutting the window here, before anything is added up, makes a running total start at zero in it
        const fetchRows = async (authorId) => trimMonths(await votesByMonthInBackground(DB_PATH, interaction.guildId, vote,
            authorId, f.channelId, f.media, f.since), window.from, window.to);
        // Everyone's rows are the chart itself when no person is chosen, otherwise only the average line's source
        const [everyone, ...personal] = await Promise.all([
            users.length === 0 || showAverage ? fetchRows(null) : [],
            ...users.map(([, person]) => fetchRows(person.id))
        ]);
        const shown = users.length ? personal : [everyone];
        // The axis follows the people charted, so the server's longer history doesn't stretch it
        const months = spanOf(...shown);
        if (!months) {
            await interaction.editReply('No votes found.');
            return;
        }
        // Months can exist only because of the other vote type, which would chart a flat line of zeros
        if (shown.every(rows => alignToMonths(rows, months, mode.pick).every(v => v === 0))) {
            await interaction.editReply(`No ${mode.label.toLowerCase()} found.`);
            return;
        }
        const divisorOf = (r) => per === 'voted' ? r.voted : r.messages;
        const icon = modeKey === 'score' ? null : emojiIconUrl(vote[modeKey].display);
        const series = shown.map((rows, i) => {
            const totals = alignToMonths(rows, months, mode.pick);
            return {
                label: users.length ? nameOf(interaction, users[i][1], users[i][0]) : mode.label,
                values: per ? ratioSeries(totals, alignToMonths(rows, months, divisorOf), cumulative)
                    : cumulative ? runningTotal(totals) : totals,
                iconUrl: icon
            };
        });
        if (showAverage) {
            // The average user: everyone's votes in a month shared between the people who posted that month. For
            // an average per message the server's own ratio already is the average, so it is used as it stands
            const everyoneTotals = alignToMonths(everyone, months, mode.pick);
            const perUser = alignToMonths(everyone, months, r => r.authors ? mode.pick(r) / r.authors : 0);
            const average = per ? ratioSeries(everyoneTotals, alignToMonths(everyone, months, divisorOf), cumulative)
                : cumulative ? runningTotal(perUser) : perUser;
            // An average per message swings wildly in the first months, when only a few messages exist. Starting it
            // where the charted people do keeps those swings from stretching the axis over the real lines
            const start = Math.min(...series.map(line => line.values.findIndex(v => v !== null)).filter(i => i >= 0));
            series.push({
                label: per ? 'Everyone' : 'Average user',
                values: average.map((v, i) => i < start ? null : v),
                colour: AVERAGE_COLOUR,
                dashed: true
            });
        }
        const shape = per ? (cumulative ? 'running average' : 'per month') : (cumulative ? 'running total' : 'per month');
        const png = await renderLineChart({
            title: [per ? `${mode.label} per ${PER_LABELS[per]}` : mode.label, shape,
                users.map(([option, person]) => nameOf(interaction, person, option)).join(' vs '),
                window.label, ...f.labels].filter(Boolean).join(' - '),
            labels: months,
            series
        });
        // Messages with no reaction aren't stored, so that average is over fewer messages than were sent
        await sendChart(interaction, png, title({ display: '📈' }, 'Votes over time', []),
            [per === 'messages' && 'Only messages with a reaction are stored, not every message sent',
                showAverage && (per ? 'Dashed line: everyone combined'
                    : 'Dashed line: average of the people who posted that month')].filter(Boolean).join(' · '),
            [vote.up.key, vote.down.key]);
    }

    async function replyEmojiGraph(interaction) {
        const window = await readWindow(interaction);
        if (!window) return;
        const server = interaction.options.getBoolean('server') ?? false;
        if (server && interaction.options.getUser('user')) {
            await interaction.reply({ content: 'Pick a person or the whole server, not both.', flags: MessageFlags.Ephemeral });
            return;
        }
        await interaction.deferReply();
        // The caller unless told otherwise, since their own emojis are what people look for first
        const user = server ? null : interaction.options.getUser('user') ?? interaction.user;
        // For the server it is everyone's totals, where given and received are the same reactions
        const given = user ? (interaction.options.getString('type') ?? 'given') === 'given' : false;
        const count = interaction.options.getInteger('count') ?? EMOJI_GRAPH_MAX;
        const cumulative = interaction.options.getBoolean('cumulative') ?? false;
        const f = readFilters(interaction);
        const tracked = getTracked(interaction.guild);
        const byKey = new Map(tracked.map(e => [e.key, e]));

        // Left out before the top emojis are picked, so the chart fills up with the next ones instead
        const excluded = new Set();
        const unknown = [];
        for (const token of (interaction.options.getString('exclude') ?? '').split(/[\s,]+/).filter(Boolean)) {
            const emoji = resolveEmoji(token, tracked);
            if (emoji) excluded.add(emoji.key);
            else unknown.push(token);
        }

        // Server: the most used emojis by the totals the autocomplete already keeps. A person: their own
        // most used, so every emoji is fetched and the busiest are picked from the totals
        const used = emojiUsage(interaction.guildId);
        const allowed = [...byKey.keys()].filter(key => !excluded.has(key));
        const candidates = user ? allowed
            : allowed.sort((a, b) => (used.get(b) ?? 0) - (used.get(a) ?? 0)).slice(0, count);
        const rows = trimMonths(await emojiByMonthInBackground(DB_PATH, interaction.guildId, candidates, given,
            user?.id ?? null, f.channelId, f.media, f.since, loadConfig().voteEmojis), window.from, window.to);

        const totals = new Map();
        for (const r of rows) totals.set(r.match_key, (totals.get(r.match_key) ?? 0) + r.total);
        const keys = [...totals.keys()].sort((a, b) => totals.get(b) - totals.get(a)).slice(0, count);
        const months = spanOf(rows);
        if (!months) {
            await interaction.editReply('No reactions found.');
            return;
        }
        const series = keys.map(key => {
            const values = alignToMonths(rows.filter(r => r.match_key === key), months, r => r.total);
            const emoji = byKey.get(key);
            return {
                label: emoji?.name ?? key,
                values: cumulative ? runningTotal(values) : values,
                iconUrl: emojiIconUrl(emoji?.display)
            };
        });
        const who = user ? `${nameOf(interaction, user)} (${given ? 'given' : 'received'})` : 'Server';
        const notes = [
            excluded.size && `Left out: ${[...excluded].map(key => byKey.get(key).name).join(', ')}`,
            unknown.length && `Not found: ${unknown.join(', ')}`
        ].filter(Boolean).join(' · ');
        const png = await renderLineChart({
            title: ['Emoji use', cumulative ? 'running total' : 'per month', who, window.label, ...f.labels]
                .filter(Boolean).join(' - '),
            labels: months,
            series
        });
        await sendChart(interaction, png, title({ display: '📊' }, 'Emoji over time', []), notes, keys);
    }

    // ---- one emoji ----

    async function replyEmoji(interaction, emoji, f) {
        await interaction.deferReply();
        const guildId = interaction.guildId;
        const cumulative = interaction.options.getBoolean('cumulative') ?? false;
        const vote = loadConfig().voteEmojis;
        const raw = await emojiStatsInBackground(DB_PATH, guildId, emoji.key, vote, f.channelId, f.media, f.since,
            EMOJI_COMPANIONS_FETCHED);
        const stats = summariseEmoji(raw.messages);
        if (!stats.messages) {
            await interaction.editReply(`No ${emoji.display} reactions found${f.labels.some(Boolean) ? ' with those filters' : ''}.`);
            return;
        }
        const pairs = summarisePairs(raw.pairs);
        const tracked = getTracked(interaction.guild);
        const displayOf = new Map(tracked.map(e => [e.key, e.display]));

        const n = (x) => x.toLocaleString('en-US');
        const pct = (x) => x > 0 && x < 0.001 ? '<0.1%' : `${(x * 100).toFixed(x < 0.1 ? 1 : 0)}%`;
        const sum = (values) => [...values].reduce((a, b) => a + b, 0);
        const channelUrl = (channelId, id) => `https://discord.com/channels/${guildId}/${channelId}/${id}`;
        const day = (ms) => `<t:${Math.floor(ms / 1000)}:d>`;
        const plural = (count, one, many = `${one}s`) => `${n(count)} ${count === 1 ? one : many}`;

        // What the server holds, for how much of it carries this emoji
        const serverMessages = sum(raw.channels.map(c => c.messages));
        const serverMedia = sum(raw.channels.map(c => c.media));
        const givenTotal = sum([...pairs.givers.values()].map(g => g.total));
        const fields = [];
        const add = (name, lines, inline = true) => {
            const value = lines.filter(Boolean).join('\n');
            if (value) fields.push({ name, value, inline });
        };

        // The emoji's pile on a message is how many people gave it, so these are the messages it did best on
        add('Biggest messages', stats.top.map((r, i) => `**${i + 1}.** ${n(r.total)} · `
            + `[#${interaction.guild?.channels.cache.get(r.channel_id)?.name ?? 'message'}](${channelUrl(r.channel_id, r.id)}) · `
            + `<@${r.author_id}> · ${day(r.at)}`), false);

        // People
        const topGiver = biggest(pairs.givers);
        const topReceiver = biggest(stats.receivers);
        const widest = biggest(pairs.fans, v => v);
        add('Top giver', [
            topGiver && `<@${topGiver.key}> · **${n(topGiver.value)}**`,
            topGiver && `${pct(topGiver.value / givenTotal)} of all given, to ${plural(topGiver.entry.people, 'person', 'people')}`
        ]);
        add('Top receiver', [
            `<@${topReceiver.key}> · **${n(topReceiver.value)}**`,
            `${pct(topReceiver.value / stats.total)} of all received, on ${plural(topReceiver.entry.messages, 'message')}`
        ]);
        add('Favourite pairing', [
            pairs.top && `<@${pairs.top.user_id}> -> <@${pairs.top.author_id}> · **${n(pairs.top.total)}**`,
            widest && `Most widely given to: <@${widest.key}> · ${plural(widest.value, 'person', 'people')}`
        ]);

        // Who it suits: the person it lands on most often, out of everything they post that gets a reaction
        const authorMessages = new Map(raw.authors.map(a => [a.author_id, a.messages]));
        const magnet = [...stats.receivers]
            .filter(([id]) => (authorMessages.get(id) ?? 0) >= MIN_MAGNET_MESSAGES)
            .map(([id, v]) => ({ id, hits: v.messages, of: authorMessages.get(id) }))
            .sort((a, b) => wilson(b.hits, b.of)[0] - wilson(a.hits, a.of)[0] || (a.id < b.id ? -1 : 1))[0];
        add('Suits them most', [magnet && `<@${magnet.id}> · on ${pct(magnet.hits / magnet.of)} of their messages (${n(magnet.hits)} of ${n(magnet.of)})`]);
        add('Self-reacts', [pairs.self > 0 && `${n(pairs.self)} times people used it on their own message`]);

        // Where
        const channelRows = [...stats.channels].sort((a, b) => b[1].total - a[1].total || (a[0] < b[0] ? -1 : 1));
        // With a channel chosen there is only the one to show
        if (!f.channelId) add('Top channels', channelRows.slice(0, 3).map(([id, v]) => `<#${id}> · ${n(v.total)}`));
        const hotspot = raw.channels
            .filter(c => c.messages >= MIN_CHANNEL_MESSAGES && stats.channels.has(c.channel_id))
            .map(c => ({ id: c.channel_id, hits: stats.channels.get(c.channel_id).messages, of: c.messages }))
            .sort((a, b) => wilson(b.hits, b.of)[0] - wilson(a.hits, a.of)[0] || (a.id < b.id ? -1 : 1))[0];
        add('Suits channel most', [!f.channelId && hotspot && `<#${hotspot.id}> · on ${pct(hotspot.hits / hotspot.of)} of its messages (${n(hotspot.hits)} of ${n(hotspot.of)})`]);

        // What it lands on
        // A content filter makes this 100% against 100%
        if (f.media === null) {
            add('Media vs text', [
                `${pct(stats.media / stats.messages)} of its messages have media`,
                serverMessages > 0 && `${pct(serverMedia / serverMessages)} of all messages with a reaction do`
            ]);
        }
        add('Pile size', [
            `${(stats.total / stats.messages).toFixed(2)} per message on average`,
            `${pct(stats.singles / stats.messages)} are a lone ${emoji.display}`
        ]);
        const companions = raw.together.filter(r => r.match_key !== emoji.key).slice(0, EMOJI_COMPANIONS);
        add('Usually with', companions.map(r =>
            `${displayOf.get(r.match_key) ?? r.match_key} ${pct(r.together / stats.messages)}`), false);

        // When
        const peak = peakMonth(stats.months, r => r.total);
        const currentMonth = new Date().toISOString().slice(0, 7);
        const { recent, prior } = trendOf(stats.months, currentMonth, r => r.total);
        // A trend needs two whole years, which a period filter would cut short
        const compared = f.since === null;
        add('Over time', [
            `First: ${day(stats.first.at)} · [jump](${channelUrl(stats.first.channel_id, stats.first.id)})`,
            `Latest: ${day(stats.last.at)} · [jump](${channelUrl(stats.last.channel_id, stats.last.id)})`,
            peak && `Best month: ${peak.month} (${n(peak.score)})`,
            compared && (recent > 0 || prior > 0) && `${n(recent)} in the last 12 months, ${n(prior)} in the 12 before`
        ]);
        const dayAt = peakIndex(stats.weekdays);
        const hourAt = peakIndex(stats.hours);
        add('Posted on', [
            dayAt !== -1 && `Most on ${WEEKDAYS[dayAt]}s (${pct(stats.weekdays[dayAt] / stats.total)})`,
            hourAt !== -1 && `Peak hour: ${String(hourAt).padStart(2, '0')}:00 UTC (${pct(stats.hours[hourAt] / stats.total)})`
        ]);

        // Rank among emojis is by raw reaction count, the way autocomplete orders them, and only means
        // something over the whole server. A vote emoji's name is shared with other servers' uploads
        const isVote = !!vote && (emoji.key === vote.up.key || emoji.key === vote.down.key);
        const used = emojiUsage(guildId);
        if (f.labels.every(l => !l) && !isVote && used.has(emoji.key)) {
            const rank = 1 + [...used.values()].filter(total => total > used.get(emoji.key)).length;
            add('Rank', [`#${rank} of ${n(used.size)} emojis used`, `${pct(used.get(emoji.key) / sum(used.values()))} of all reactions`]);
        }

        const months = spanOf(stats.months);
        let png = null;
        if (months.length >= 2) {
            const values = alignToMonths(stats.months, months, r => r.total);
            png = await renderLineChart({
                title: [`${emoji.name} reactions`, cumulative ? 'running total' : 'per month', ...f.labels].filter(Boolean).join(' - '),
                labels: months,
                series: [{ label: emoji.name, values: cumulative ? runningTotal(values) : values, iconUrl: emojiIconUrl(emoji.display) }]
            });
        }

        await sendChart(interaction, png, title(emoji, 'Analysis', f.labels), png ? '' : 'Too short a span to chart', [emoji.key], {
            description: `**${n(stats.total)}** reactions on **${n(stats.messages)}** messages, `
                + (pairs.givers.size ? `from **${n(pairs.givers.size)}** people to **${n(stats.receivers.size)}**` : `to **${n(stats.receivers.size)}** people`)
                + (serverMessages > 0 ? `\nOn ${pct(stats.messages / serverMessages)} of messages with a reaction` : ''),
            thumbnail: emojiIconUrl(emoji.display, 128),
            fields
        });
    }

    const per1000 = (down, votes) => votes ? (down / votes * 1000).toFixed(1) : '0.0';

    // ---- channels ----

    async function replyChannels(interaction) {
        const vote = await requireVotes(interaction);
        if (!vote) return;
        await interaction.deferReply();
        const sortKey = interaction.options.getString('sort') ?? 'score';
        const f = readFilters(interaction);
        // A trend compares two whole years, which a period filter would cut short
        if (sortKey === 'trending' && f.since !== null) {
            await interaction.editReply('Trending compares the last 12 months with the 12 before, so it cannot be combined with a period.');
            return;
        }
        // Here the channel option picks one to show in detail instead of filtering, so every channel is still
        // fetched to rank it against the rest. The first label is that channel's, which the title doesn't want
        const focusId = f.channelId;
        const labels = f.labels.slice(1);
        const guildId = interaction.guildId;
        const [stats, detail] = await Promise.all([
            channelStatsInBackground(DB_PATH, guildId, vote, f.media, f.since),
            focusId ? channelDetailInBackground(DB_PATH, guildId, vote, focusId, f.media, f.since) : null
        ]);

        const n = (x) => x.toLocaleString('en-US');
        const sign = (x) => x > 0 ? `+${n(x)}` : n(x);
        const pct = (x) => x > 0 && x < 0.001 ? '<0.1%' : `${(x * 100).toFixed(x < 0.1 ? 1 : 0)}%`;
        const each = (x) => (x > 0 ? '+' : '') + x.toFixed(2);
        const votesIn = (c) => c.up + c.down;
        const mediaAverage = (c) => c.media_score / c.media_voted;
        const textAverage = (c) => c.text_score / c.text_voted;

        const monthsOf = new Map();
        for (const r of stats.months) {
            if (!monthsOf.has(r.channel_id)) monthsOf.set(r.channel_id, []);
            monthsOf.get(r.channel_id).push(r);
        }
        const currentMonth = new Date().toISOString().slice(0, 7);
        const channels = stats.channels.map(c => ({
            ...c, score: c.up - c.down, ...trendOf(monthsOf.get(c.channel_id) ?? [], currentMonth)
        }));

        // How each ranking orders channels and describes one. ok limits who can be ranked, so a channel with a
        // handful of messages doesn't top an average. votes: false for rankings that don't depend on votes
        const SORTS = {
            score: { title: 'Net score', value: c => c.score,
                show: c => `${sign(c.score)} (${n(c.up)} up, ${n(c.down)} down)` },
            upvotes: { title: 'Upvotes', value: c => c.up,
                show: c => `${n(c.up)} upvotes (${sign(c.score)} score)` },
            downvotes: { title: 'Downvotes', value: c => c.down,
                show: c => `${n(c.down)} downvotes (${per1000(c.down, votesIn(c))} per 1,000 votes)` },
            approval: { title: 'Approval', min: `At least ${MIN_CHANNEL_VOTES} votes`,
                ok: c => votesIn(c) >= MIN_CHANNEL_VOTES, value: c => wilson(c.up, votesIn(c))[0],
                show: c => `${per1000(c.down, votesIn(c))} down per 1,000 votes (${n(c.up)} up, ${n(c.down)} down)` },
            average: { title: 'Score per message with a reaction', min: `At least ${MIN_CHANNEL_MESSAGES} messages`,
                ok: c => c.messages >= MIN_CHANNEL_MESSAGES, value: c => c.score / c.messages,
                show: c => `${(c.score / c.messages).toFixed(2)} per message (${n(c.messages)} messages)` },
            controversy: { title: 'Most controversial', min: `At least ${MIN_CHANNEL_MESSAGES} messages with a vote`,
                ok: c => c.voted >= MIN_CHANNEL_MESSAGES, value: c => c.both_votes / c.voted,
                show: c => `${pct(c.both_votes / c.voted)} of voted messages got both (${n(c.both_votes)} of ${n(c.voted)})` },
            messages: { title: 'Messages with a reaction', votes: false, value: c => c.messages,
                show: c => `${n(c.messages)} messages (${n(c.authors)} people)` },
            posters: { title: 'People posting', votes: false, value: c => c.authors,
                show: c => `${n(c.authors)} people (${n(c.messages)} messages)` },
            media: { title: 'Share with media', votes: false, min: `At least ${MIN_CHANNEL_MESSAGES} messages`,
                ok: c => c.messages >= MIN_CHANNEL_MESSAGES, value: c => c.media / c.messages,
                show: c => `${pct(c.media / c.messages)} have media (${n(c.media)} of ${n(c.messages)})` },
            mediaedge: { title: 'Media vs text edge',
                min: `At least ${MIN_MEDIA_GROUP} media and ${MIN_MEDIA_GROUP} text messages with a vote`,
                ok: c => c.media_voted >= MIN_MEDIA_GROUP && c.text_voted >= MIN_MEDIA_GROUP,
                value: c => mediaAverage(c) - textAverage(c),
                show: c => `media ${each(mediaAverage(c))} vs text ${each(textAverage(c))} per message with a vote` },
            trending: { title: 'Trending', min: `At least ${MIN_TREND_PRIOR} score in the 12 months before`,
                ok: c => c.prior >= MIN_TREND_PRIOR, value: c => c.recent / c.prior,
                show: c => `${(c.recent / c.prior).toFixed(1)}x: ${sign(c.recent)} in the last 12 months, ${sign(c.prior)} before` }
        };
        const ranked = (key) => {
            const sort = SORTS[key];
            return channels
                .filter(c => (sort.votes === false || votesIn(c) > 0) && (sort.ok?.(c) ?? true))
                .sort((a, b) => sort.value(b) - sort.value(a) || b.score - a.score);
        };
        // "#3 of 12", or null when the channel isn't eligible for that ranking
        const rankOf = (key, c) => {
            const list = ranked(key);
            const at = list.findIndex(x => x.channel_id === c.channel_id);
            return at === -1 ? null : `#${at + 1} of ${list.length}`;
        };

        const keys = [vote.up.key, vote.down.key];
        const footerOf = (...parts) => [...parts, isScanning(guildId, keys) && 'Still counting older messages, totals may change.']
            .filter(Boolean).join(' · ');

        if (!focusId) {
            const sort = SORTS[sortKey];
            const rows = ranked(sortKey);
            const embed = new EmbedBuilder()
                .setTitle(title({ display: '📺' }, `Channels · ${sort.title}`, labels))
                .setDescription((rows.length
                    ? rows.slice(0, TOP_N).map((c, i) => `**${i + 1}.** <#${c.channel_id}> — ${sort.show(c)}`).join('\n')
                    : 'No channels to rank yet.') + (sortKey === 'approval' ? `\n\n${WILSON_EXPLAINER}` : ''));
            const footer = footerOf(sort.min, rows.length && `${rows.length} channels ranked`);
            if (footer) embed.setFooter({ text: footer });
            await interaction.editReply({ embeds: [embed], allowedMentions: { parse: [] } });
            return;
        }

        // One channel in detail
        const c = channels.find(x => x.channel_id === focusId);
        if (!c) {
            await interaction.editReply('Nothing is stored for that channel yet.');
            return;
        }
        const tracked = getTracked(interaction.guild);
        const serverScore = channels.reduce((sum, x) => sum + x.score, 0);
        const link = (r) => `[Jump](https://discord.com/channels/${guildId}/${focusId}/${r.id}) · ${sign(r.net)} `
            + `(${n(r.up)} up, ${n(r.down)} down) · <@${r.author_id}> · <t:${Math.floor(createdAt(r.id) / 1000)}:d>`;
        const embed = new EmbedBuilder()
            .setTitle(title({ display: '📺' }, 'Channel', labels))
            .setDescription(`<#${focusId}>`);
        const add = (name, lines) => {
            const value = lines.filter(Boolean).join('\n');
            if (value) embed.addFields({ name, value, inline: true });
        };

        add('Score', [
            `**${sign(c.score)}** (${n(c.up)} up, ${n(c.down)} down)`,
            rankOf('score', c) && `${rankOf('score', c)} channels by score`,
            serverScore > 0 && c.score > 0 && `${pct(c.score / serverScore)} of the server's score`
        ]);
        if (votesIn(c) > 0) {
            add('Approval', [
                `${per1000(c.down, votesIn(c))} downvotes per 1,000 votes`,
                rankOf('approval', c) && `${rankOf('approval', c)} channels`
            ]);
        }
        add('Messages with a reaction', [
            `**${n(c.messages)}** from ${n(c.authors)} people`,
            c.messages > 0 && `${pct(c.voted / c.messages)} got a vote, ${pct(c.media / c.messages)} have media`
        ]);
        if (c.messages > 0) {
            add('Average score', [
                `${(c.score / c.messages).toFixed(2)} per message with a reaction`,
                c.voted > 0 && `${(c.score / c.voted).toFixed(2)} per message with a vote`,
                rankOf('average', c) && `${rankOf('average', c)} channels`
            ]);
        }
        if (c.media_voted > 0 && c.text_voted > 0) {
            add('Media vs text', [
                `Media ${each(mediaAverage(c))} per message with a vote (${n(c.media_voted)} messages)`,
                `Text ${each(textAverage(c))} per message with a vote (${n(c.text_voted)} messages)`
            ]);
        }
        if (c.voted > 0) {
            add('Controversial', [
                `${pct(c.both_votes / c.voted)} of voted messages got both an upvote and a downvote (${n(c.both_votes)})`,
                rankOf('controversy', c) && `${rankOf('controversy', c)} channels`
            ]);
        }

        const topPoster = detail.authors.map(r => ({ ...r, net: r.up - r.down })).sort((a, b) => b.net - a.net)[0];
        const upvoters = detail.voters.filter(r => r.up_given > 0).sort((a, b) => b.up_given - a.up_given);
        add('People', [
            `${n(upvoters.length)} people gave upvotes here`,
            topPoster && `Top poster: <@${topPoster.author_id}> · ${sign(topPoster.net)}`
                + (c.score > 0 && topPoster.net > 0 ? ` (${pct(topPoster.net / c.score)} of the channel's score)` : ''),
            upvoters[0] && `Biggest upvoter: <@${upvoters[0].user_id}> · ${n(upvoters[0].up_given)}`
        ]);

        const peak = peakMonth(monthsOf.get(focusId) ?? []);
        // The two-year comparison is only fair on all-time numbers, but the best month stands on its own
        const compared = f.since === null;
        add('Trend', [
            compared && (c.recent !== 0 || c.prior !== 0) && `${sign(c.recent)} in the last 12 months, ${sign(c.prior)} in the 12 before`,
            compared && c.prior >= MIN_TREND_PRIOR && `${(c.recent / c.prior).toFixed(1)}x last year's pace`,
            peak && `Best month: ${peak.month} (${sign(peak.score)})`
        ]);

        add('Best message', [detail.best && link(detail.best)]);
        add('Worst message', [detail.worst && link(detail.worst)]);
        const displayOf = new Map(tracked.map(e => [e.key, e.display]));
        const others = detail.emojis.filter(e => !keys.includes(e.match_key)).slice(0, 6);
        add('Most used emojis', [others.map(e => `${displayOf.get(e.match_key) ?? e.match_key} ${n(e.total)}`).join(' · ')]);

        const footer = footerOf('Only messages with a reaction are stored');
        embed.setFooter({ text: footer });
        await interaction.editReply({ embeds: [embed], allowedMentions: { parse: [] } });
    }

    async function replyVotes(interaction) {
        const vote = await requireVotes(interaction);
        if (!vote) return;
        await interaction.deferReply();
        const view = interaction.options.getString('view');
        const f = readFilters(interaction);
        const n = (x) => x.toLocaleString('en-US');
        const keys = [vote.up.key, vote.down.key];
        const sign = (x) => x > 0 ? `+${n(x)}` : n(x);
        let heading;
        let lines;
        let footer = null;
        // Approval and both voter rankings are ordered by the Wilson bound
        const explainer = ['approval', 'harshest', 'kindest'].includes(view) ? WILSON_EXPLAINER : null;

        if (view === 'bestmessages' || view === 'worstmessages') {
            const rows = await votesByMessageInBackground(DB_PATH, view === 'worstmessages', interaction.guildId,
                vote, f.channelId, f.media, f.since, TOP_N);
            const channelName = (id) => interaction.guild?.channels.cache.get(id)?.name ?? 'message';
            heading = view === 'bestmessages' ? 'Best messages by net score' : 'Worst messages by net score';
            lines = rows.map((r, i) => `**${i + 1}.** ${sign(r.net)} (${n(r.up)} up, ${n(r.down)} down) · <@${r.author_id}> · `
                + `[#${channelName(r.channel_id)}](https://discord.com/channels/${interaction.guildId}/${r.channel_id}/${r.id}) · `
                + `<t:${Math.floor(createdAt(r.id) / 1000)}:d>`);
        } else if (view === 'net' || view === 'approval') {
            const rows = await votesByAuthorInBackground(DB_PATH, interaction.guildId, vote, f.channelId, f.media, f.since);
            if (view === 'net') {
                heading = 'Net score received';
                lines = rows.map(r => ({ ...r, net: r.up - r.down })).filter(r => r.net !== 0)
                    .sort((a, b) => b.net - a.net).slice(0, TOP_N)
                    .map((r, i) => `**${i + 1}.** <@${r.author_id}> — ${sign(r.net)} (${n(r.up)} up, ${n(r.down)} down)`);
            } else {
                heading = 'Approval';
                lines = rows.filter(r => r.up + r.down >= MIN_VOTES)
                    .sort((a, b) => wilson(b.up, b.up + b.down)[0] - wilson(a.up, a.up + a.down)[0]).slice(0, TOP_N)
                    .map((r, i) => `**${i + 1}.** <@${r.author_id}> — ${per1000(r.down, r.up + r.down)} down per 1,000 votes `
                        + `(${n(r.up)} up, ${n(r.down)} down)`);
                footer = `At least ${MIN_VOTES} votes to be ranked`;
            }
        } else {
            const rows = (await votingHabits(interaction.guildId, f, vote))
                .map(r => ({ ...r, votes: r.up_given + r.down_given }))
                .filter(r => r.votes >= MIN_VOTES);
            const harshest = view === 'harshest';
            heading = harshest ? 'Harshest voters' : 'Kindest voters';
            // Ranked by how sure we are of the rate: the low end for harsh, the high end for kind
            const rank = (r) => harshest ? -wilson(r.down_given, r.votes)[0] : wilson(r.down_given, r.votes)[1];
            lines = rows.sort((a, b) => rank(a) - rank(b)).slice(0, TOP_N)
                .map((r, i) => `**${i + 1}.** <@${r.user_id}> — ${per1000(r.down_given, r.votes)} down per 1,000 votes `
                    + `(${n(r.up_given)} up, ${n(r.down_given)} down given)`);
            footer = `At least ${MIN_VOTES} votes to be ranked`;
        }

        const footerText = [footer, isScanning(interaction.guildId, keys) && 'Still counting older messages, totals may change.']
            .filter(Boolean).join(' · ');
        const embed = new EmbedBuilder()
            .setTitle(title({ display: '🗳️' }, heading, f.labels))
            .setDescription((lines.length ? lines.join('\n') : 'Nothing to rank yet.') + (explainer ? `\n\n${explainer}` : ''));
        if (footerText) embed.setFooter({ text: footerText });
        await interaction.editReply({ embeds: [embed], allowedMentions: { parse: [] } });
    }

    // ---- /featured and the daily featured post ----

    // Who can see a channel, to make sure a featured message posted there doesn't come from a channel they
    // can't see. With the member list loaded that's every person who can view it; without it, a message is
    // only featured from channels everyone (the @everyone role) can view.
    function viewersOf(guild, channel) {
        if (!membersLoaded || !channel) return [guild.roles.everyone];
        return [...guild.members.cache.filter(m => !m.user.bot
            && channel.permissionsFor(m)?.has(PermissionFlagsBits.ViewChannel)).values()];
    }
    const visibleToAll = (channel, viewers) =>
        viewers.every(v => channel.permissionsFor(v)?.has(PermissionFlagsBits.ViewChannel));

    // upvote by default: the vote emoji if set up, otherwise a tracked emoji named upvote
    function featuredEmoji(guild, input) {
        const tracked = getTracked(guild);
        if (input) return resolveEmoji(input, tracked) ?? null;
        const up = loadConfig().voteEmojis?.up;
        return (up && (tracked.find(e => e.key === up.key) ?? up)) ?? tracked.find(e => e.key === 'upvote') ?? null;
    }

    // The top message of a calendar day that the people in `postedIn` can all see, as a card (a Components V2
    // container, so buttons can go inside it), or null if there is none.
    // `from` limits it to one channel's messages, or null for all
    async function featuredReply(guild, emoji, day, heading, postedIn, from = null) {
        const timezone = loadConfig().timezone;
        const rows = db.topMessagesBetween(guild.id, emoji.key, from?.id ?? null,
            startOfDay(day, timezone), startOfDay(nextDay(day), timezone), FEATURED_CANDIDATES);
        const viewers = rows.length ? viewersOf(guild, postedIn) : [];

        for (const row of rows) {
            const channel = guild.channels.cache.get(row.channel_id);
            if (!channel || !visibleToAll(channel, viewers)) continue;
            // Message content isn't stored, so it is fetched when featured. Deleted ones are skipped.
            let message;
            try {
                message = await channel.messages.fetch(row.id);
            } catch {
                continue;
            }

            // Reposts are credited to the original poster, the same as the leaderboard
            const member = guild.members.cache.get(row.author_id) ?? await guild.members.fetch(row.author_id).catch(() => null);
            const author = member ?? (message.author.id === row.author_id ? message.author : null);
            const name = member?.displayName ?? author?.globalName ?? author?.username ?? 'Someone';
            const card = new ContainerBuilder();

            // Who posted it and the heading, with their avatar on the right
            // Plain text, no link: in the daily post Discord showed a linked heading as raw markdown
            const top = new TextDisplayBuilder().setContent(`**${name}**\n### ⭐ ${heading}`);
            const avatar = author?.displayAvatarURL({ size: 128 });
            if (avatar) {
                card.addSectionComponents(new SectionBuilder().addTextDisplayComponents(top)
                    .setThumbnailAccessory(new ThumbnailBuilder().setURL(avatar)));
            } else {
                card.addTextDisplayComponents(top);
            }

            // A card's text is limited to 4000 characters in all, so long messages are cut shorter than that
            const images = [...message.attachments.values()].filter(a => a.contentType?.startsWith('image/'));
            const otherFiles = [...message.attachments.values()].filter(a => !images.includes(a));
            // A bare message link shows as a channel chip (# channel › 💬) that jumps to the message
            const summary = `${emoji.display} **${row.total}** · <@${row.author_id}> · ${message.url}`;
            const files = otherFiles.map(a => `📎 [${a.name}](${a.url})`).join('\n');
            const content = message.content.length > 3000 ? message.content.slice(0, 3000) + '…' : message.content;
            card.addTextDisplayComponents(new TextDisplayBuilder().setContent([content, files, summary].filter(Boolean).join('\n\n')));

            const image = images[0]?.url ?? message.embeds.map(e => e.image?.url ?? e.thumbnail?.url).find(Boolean)
                ?? message.stickers.first()?.url;
            if (image) card.addMediaGalleryComponents(new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder().setURL(image)));

            // Shown in each viewer's own timezone and format
            card.addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# <t:${Math.floor(message.createdTimestamp / 1000)}:f>`));
            return card;
        }
        return null;
    }

    // A card as a whole message. Mentions in it never ping.
    const cardMessage = (card) => ({ flags: MessageFlags.IsComponentsV2, components: [card], allowedMentions: { parse: [] } });

    // Buttons that step through FEATURED_AGO, counted back from `base` (the day the message was first shown).
    // `start` is the step it was first shown on, which it goes back to when the buttons end. Everything is in
    // the button IDs, so a press after a restart still works. emojiKey is '' for the default upvote emoji.
    function featuredButtons(base, index, start, emojiKey, from) {
        if (index < 0) return [];
        const id = (i) => ['featured', dayKey(base), i, start, from?.id ?? '', emojiKey].join(':');
        const older = FEATURED_AGO[index + 1];
        const newer = FEATURED_AGO[index - 1];
        return [new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(id(index + 1)).setLabel(older ? `◀ ${older} ago` : '◀ Older')
                .setStyle(ButtonStyle.Secondary).setDisabled(!older),
            // Back to the step it was first shown on. Its own ID, since button IDs in a message must differ.
            new ButtonBuilder().setCustomId(id('reset')).setEmoji('↩️')
                .setStyle(ButtonStyle.Secondary).setDisabled(index === start),
            new ButtonBuilder().setCustomId(id(index - 1)).setLabel(newer ? `${newer} ago ▶` : 'Newer ▶')
                .setStyle(ButtonStyle.Secondary).setDisabled(!newer))];
    }

    // The featured message from `ago` before `base`, with the buttons unless `ended`. found is false when
    // nothing got the emoji. `start` is the FEATURED_AGO step it was first shown on (default: this one).
    async function featuredMessage(guild, emoji, emojiKey, base, ago, from, postedIn, { start, ended = false } = {}) {
        const index = FEATURED_AGO.indexOf(ago.label);
        const day = dateBefore(base, ago);
        const today = dayKey(zonedParts(Date.now(), loadConfig().timezone));
        const heading = `${ago.label} ago${dayKey(base) === today ? ' today' : ''} · ${dayLabel(day)}`
            + (from ? ` · #${from.name}` : '');
        const card = await featuredReply(guild, emoji, day, heading, postedIn, from);
        const shown = card ?? new ContainerBuilder().addTextDisplayComponents(new TextDisplayBuilder()
            .setContent(`Nothing got a ${emoji.display} on ${dayLabel(day)}${from ? ` in <#${from.id}>` : ''}.`));
        const buttons = ended ? [] : featuredButtons(base, index, start ?? index, emojiKey, from);
        // The buttons go inside the card
        if (buttons.length) shown.addActionRowComponents(...buttons);
        return { found: Boolean(card), day, hasButtons: buttons.length > 0, payload: cardMessage(shown) };
    }

    // Like /topmessages, a /featured reply's buttons last about 15 minutes (the limit for editing a slash command
    // reply), then it goes back to the step it was first shown on and the buttons are removed. `edit` changes it.
    function endFeaturedButtons(edit, ...args) {
        setTimeout(async () => {
            try {
                const { payload } = await featuredMessage(...args, { ended: true });
                await edit(payload);
            } catch (err) {
                log.warn(`Featured: couldn't remove the buttons: ${err.message}`);
            }
        }, PAGE_BUTTONS_MS).unref();
    }

    async function pressFeatured(interaction) {
        const [, baseText, indexText, startText, fromId, ...emojiParts] = interaction.customId.split(':');
        const { guild } = interaction;
        const base = parseDay(baseText);
        const start = Number(startText);
        const index = indexText === 'reset' ? start : Number(indexText);
        const emojiKey = emojiParts.join(':');
        const emoji = featuredEmoji(guild, emojiKey || null);
        const from = fromId ? guild.channels.cache.get(fromId) : null;
        if (!base || !FEATURED_AGO[index] || !FEATURED_AGO[start] || !emoji || (fromId && !from)) {
            await interaction.reply({ content: "This can't be changed any more, run /featured instead.", flags: MessageFlags.Ephemeral });
            return;
        }
        // A /featured reply past its time (the bot restarted before the buttons were removed) goes back to
        // the first step and ends. Daily posts aren't replies to a command, and keep their buttons for good.
        const isReply = Boolean(interaction.message.interactionMetadata ?? interaction.message.interaction);
        const ended = isReply && Date.now() - interaction.message.createdTimestamp >= PAGE_BUTTONS_MS;
        const ago = parseAgo(FEATURED_AGO[ended ? start : index]);
        // Fetching the message can take more than the 3 seconds Discord allows
        await interaction.deferUpdate();
        const { payload } = await featuredMessage(guild, emoji, emojiKey, base, ago, from,
            interaction.channel ?? guild.channels.cache.get(interaction.channelId), { start, ended });
        // A post from before cards (an embed) has its embed and text cleared as it becomes a card
        const old = !interaction.message.flags?.has(MessageFlags.IsComponentsV2);
        await interaction.editReply(old ? { ...payload, content: null, embeds: [] } : payload);
    }

    async function replyFeatured(interaction) {
        const { guild } = interaction;
        const emoji = featuredEmoji(guild, interaction.options.getString('emoji'));
        if (!emoji) {
            await interaction.reply({
                content: interaction.options.getString('emoji')
                    ? "That emoji isn't tracked."
                    : 'There is no upvote emoji to go by. Pick an emoji, or add "voteEmojis" to the leaderboard config.',
                flags: MessageFlags.Ephemeral
            });
            return;
        }

        const timezone = loadConfig().timezone;
        const today = zonedParts(Date.now(), timezone);
        const from = interaction.options.getChannel('channel');
        const postedIn = interaction.channel ?? guild.channels.cache.get(interaction.channelId);
        const dateText = interaction.options.getString('date');
        if (!dateText) {
            const ago = parseAgo(interaction.options.getString('ago') ?? '1 year');
            // Fetching the messages can take more than the 3 seconds Discord allows before a reply
            await interaction.deferReply();
            const emojiKey = interaction.options.getString('emoji') ? emoji.key : '';
            const { payload, hasButtons } = await featuredMessage(guild, emoji, emojiKey, today, ago, from, postedIn);
            await interaction.editReply(payload);
            if (hasButtons) {
                endFeaturedButtons(p => interaction.editReply(p), guild, emoji, emojiKey, today, ago, from, postedIn);
            }
            return;
        }

        // An exact day has no buttons, since there's nothing to step through
        const day = parseDay(dateText);
        if (!day || dayKey(day) > dayKey(today)) {
            await interaction.reply({ content: 'The date should be a day in the past, like 2024-03-15.', flags: MessageFlags.Ephemeral });
            return;
        }
        const heading = `Featured · ${dayLabel(day)}` + (from ? ` · #${from.name}` : '');
        await interaction.deferReply();
        const card = await featuredReply(guild, emoji, day, heading, postedIn, from);
        await interaction.editReply(card ? cardMessage(card) : {
            content: `Nothing got a ${emoji.display} on ${dayLabel(day)}${from ? ` in <#${from.id}>` : ''}.`, allowedMentions: { parse: [] }
        });
    }

    // Checked every 30 seconds. A post only goes out in the few minutes after its time, so starting the bot
    // or adding the config later in the day doesn't post until tomorrow. Each post's last day is saved, so a
    // restart during those minutes doesn't post twice.
    const featuredWarnings = new Set();
    function warnOnce(message) {
        if (featuredWarnings.has(message)) return;
        featuredWarnings.add(message);
        log.warn(message);
    }

    async function postFeatured() {
        const { featured, timezone } = loadConfig();
        if (!featured.length) return;
        const now = zonedParts(Date.now(), timezone);
        const today = dayKey(now);

        const findChannel = (guild, nameOrId) => guild.channels.cache.get(nameOrId)
            ?? guild.channels.cache.find(c => c.name.toLowerCase() === nameOrId.toLowerCase() && c.isTextBased());

        for (const entry of featured) {
            const minutesPast = now.hour * 60 + now.minute - entry.minute;
            if (minutesPast < 0 || minutesPast >= FEATURED_WINDOW_MINUTES) continue;
            let found = false;
            for (const guild of client.guilds.cache.values()) {
                const channel = findChannel(guild, entry.channel);
                if (!channel) continue;
                found = true;
                const from = entry.from && findChannel(guild, entry.from);
                if (entry.from && !from) {
                    warnOnce(`Featured post: no channel named or with the ID "${entry.from}" to feature messages from`);
                    continue;
                }
                const key = `featured:${channel.id}:${entry.emoji ?? 'upvote'}:${entry.ago.label}` + (from ? `:${from.id}` : '');
                if (db.getSetting(key) === today) continue;
                // Saved first, so a failure isn't retried every 30 seconds
                db.setSetting(key, today);

                const emoji = featuredEmoji(guild, entry.emoji);
                if (!emoji) {
                    log.warn(`Featured post: ${entry.emoji ? `"${entry.emoji}" isn't a tracked emoji` : 'no upvote emoji set up (voteEmojis)'}`);
                    continue;
                }
                const needed = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks];
                if (!channel.permissionsFor(guild.members.me)?.has(needed)) {
                    log.warn(`Featured post: the bot needs View Channel, Send Messages and Embed Links in #${channel.name}`);
                    continue;
                }
                try {
                    const emojiKey = entry.emoji ? emoji.key : '';
                    const { found, day, payload } = await featuredMessage(guild, emoji, emojiKey, now, entry.ago, from || null, channel);
                    if (found) {
                        // Its buttons stay for good, unlike a /featured reply's
                        await channel.send(payload);
                        log.info(`Featured post: posted ${emoji.name} from ${dayLabel(day)} in #${channel.name}`);
                    } else {
                        log.info(`Featured post: nothing got a ${emoji.name} on ${dayLabel(day)}, skipped`);
                    }
                } catch (err) {
                    log.error(`Featured post failed: ${err.message}`);
                }
            }
            if (!found) warnOnce(`Featured post: no channel named or with the ID "${entry.channel}"`);
        }
    }

    client.once(Events.ClientReady, () => {
        let posting = false;
        setInterval(async () => {
            if (posting) return;
            posting = true;
            try {
                await postFeatured();
            } catch (err) {
                log.error(`Featured post failed: ${err.message}`);
            } finally {
                posting = false;
            }
        }, FEATURED_CHECK_MS).unref();
    });

    // /topmessages replies that can still change page, by message ID: { page, pageCount, render }
    const pagedReplies = new Map();

    async function replyTopMessages(interaction, emoji, f, scanning) {
        const user = interaction.options.getUser('user');
        const userLabel = user && '@' + (interaction.options.getMember('user')?.displayName ?? user.username);
        // Every page is fetched up front, so changing page needs no database work
        const rows = db.topMessages(interaction.guildId, emoji.key, user?.id ?? null, f.channelId, f.media, f.since,
            TOP_N * MAX_PAGES);
        const pageCount = Math.max(1, Math.ceil(rows.length / TOP_N));
        const heading = title(emoji, 'Top Messages', [userLabel, ...f.labels]);

        // The channel name links to the message (keeps lines short enough not to wrap), and <t:time:d>
        // renders as a date in the viewer's own format
        const channelName = (id) => interaction.guild?.channels.cache.get(id)?.name ?? 'message';
        const line = (r, i) => `**${i + 1}.** ${r.total} · <@${r.author_id}> · `
            + `[#${channelName(r.channel_id)}](https://discord.com/channels/${interaction.guildId}/${r.channel_id}/${r.id}) · `
            + `<t:${Math.floor(createdAt(r.id) / 1000)}:d>`;

        // Once paging has ended the reply shows page 1 with no buttons or page number
        const render = (page, ended = false) => {
            const start = page * TOP_N;
            const embed = new EmbedBuilder()
                .setTitle(heading)
                .setDescription(rows.length
                    ? rows.slice(start, start + TOP_N).map((r, i) => line(r, start + i)).join('\n')
                    : 'No messages found.');
            const footer = [
                pageCount > 1 && !ended && `Page ${page + 1}/${pageCount}`,
                scanning && 'Still counting older messages, totals may change.'
            ].filter(Boolean).join(' · ');
            if (footer) embed.setFooter({ text: footer });

            const components = pageCount > 1 && !ended ? [new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId('topmessages:prev').setLabel('Previous')
                    .setStyle(ButtonStyle.Secondary).setDisabled(page === 0),
                new ButtonBuilder().setCustomId('topmessages:next').setLabel('Next')
                    .setStyle(ButtonStyle.Secondary).setDisabled(page === pageCount - 1))] : [];

            // Mentions in embeds don't notify anyway, but make sure the reply can never ping
            return { embeds: [embed], components, allowedMentions: { parse: [] } };
        };

        const response = await interaction.reply({ ...render(0), withResponse: true });
        if (pageCount === 1) return;

        const messageId = response.resource.message.id;
        pagedReplies.set(messageId, { page: 0, pageCount, render });
        // The bot can only edit its reply for 15 minutes, so just before that it goes back to page 1
        // and the buttons are removed
        setTimeout(() => {
            pagedReplies.delete(messageId);
            interaction.editReply(render(0, true)).catch(() => {});
        }, PAGE_BUTTONS_MS).unref();
    }

    async function changePage(interaction) {
        const state = pagedReplies.get(interaction.message.id);
        if (!state) {
            // Expired, or from before a restart
            await interaction.update({ components: [] });
            return;
        }
        const step = interaction.customId === 'topmessages:next' ? 1 : -1;
        state.page = Math.min(Math.max(state.page + step, 0), state.pageCount - 1);
        await interaction.update(state.render(state.page));
    }

    client.on(Events.InteractionCreate, async (interaction) => {
        if (interaction.isButton() && interaction.customId.startsWith('topmessages:')) {
            try {
                await changePage(interaction);
            } catch (err) {
                log.error(`/topmessages page change failed: ${err.message}`);
            }
            return;
        }
        if (interaction.isButton() && interaction.customId.startsWith('featured:')) {
            try {
                await pressFeatured(interaction);
            } catch (err) {
                log.error(`/featured button failed: ${err.message}`);
            }
            return;
        }

        if (!COMMAND_NAMES.includes(interaction.commandName)) return;
        try {
            if (interaction.isAutocomplete()) {
                const typed = interaction.options.getFocused().replaceAll(':', '').trim().toLowerCase();
                // Only 25 suggestions fit: names starting with what was typed first, then the most used
                const usage = emojiUsage(interaction.guildId);
                const startsWith = (e) => e.name.toLowerCase().startsWith(typed) ? 0 : 1;
                const choices = getTracked(interaction.guild)
                    .filter(e => e.name.toLowerCase().includes(typed) || e.key.includes(typed))
                    .sort((a, b) => startsWith(a) - startsWith(b) || (usage.get(b.key) ?? 0) - (usage.get(a.key) ?? 0))
                    .slice(0, 25)
                    .map(e => ({ name: e.label, value: e.key }));
                await interaction.respond(choices);
                return;
            }

            if (!interaction.isChatInputCommand()) return;

            if (interaction.commandName === 'profile') {
                await replyProfile(interaction);
                return;
            }
            if (interaction.commandName === 'featured') {
                await replyFeatured(interaction);
                return;
            }
            // These have no emoji option, so they are handled before the emoji lookup below
            const voteCommand = { votegraph: replyVoteGraph, emojigraph: replyEmojiGraph, votes: replyVotes, channels: replyChannels }[interaction.commandName];
            if (voteCommand) {
                await voteCommand(interaction);
                return;
            }

            const tracked = getTracked(interaction.guild);
            const emoji = resolveEmoji(interaction.options.getString('emoji'), tracked);
            if (!emoji) {
                // Keep the reply under Discord's message length limit when every server emoji is tracked
                const SHOWN = 40;
                const list = tracked.slice(0, SHOWN).map(e => e.display).join(' ') || '(none configured)';
                const more = tracked.length > SHOWN ? ` and ${tracked.length - SHOWN} more` : '';
                await interaction.reply({
                    content: `That emoji isn't tracked. Tracked emojis: ${list}${more}`,
                    flags: MessageFlags.Ephemeral
                });
                return;
            }

            const filters = readFilters(interaction);
            const scanning = scanningGuilds.has(interaction.guildId) || db.hasPending(interaction.guildId, emoji.key);

            if (interaction.commandName === 'topmessages') {
                await replyTopMessages(interaction, emoji, filters, scanning);
                return;
            }
            if (interaction.commandName === 'emoji') {
                await replyEmoji(interaction, emoji, filters);
                return;
            }

            const embed = leaderboardEmbed(interaction, emoji, filters);
            if (scanning) embed.setFooter({ text: 'Still counting older messages, totals may change.' });

            // Mentions in embeds don't notify anyway, but make sure the reply can never ping
            await interaction.reply({ embeds: [embed], allowedMentions: { parse: [] } });
        } catch (err) {
            log.error(`/${interaction.commandName} failed: ${err.message}`);
            if (interaction.deferred) await interaction.editReply('Something went wrong, try again in a moment.').catch(() => {});
        }
    });
};

// The Server Members intent is only requested when repost bots are configured, since it's a privileged
// intent that has to be switched on in the Discord Developer Portal first
module.exports.extraIntents = () => configuredRepostBots().length ? [GatewayIntentBits.GuildMembers] : [];
