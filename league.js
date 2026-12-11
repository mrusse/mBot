// The recommendation league: an admin starts a league, everyone submits one song with /recommend before a
// deadline, then the bot reveals the songs one at a time in a channel, spread over the rest of the league.
//
// Admins are set in leaderboard-config.json, as user IDs or usernames:  "league": { "admins": ["123..."] }
// Days and times follow its "timezone", like /featured.

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const {
    ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, ContainerBuilder, Events, InteractionContextType,
    MessageFlags, PermissionFlagsBits, SectionBuilder, SeparatorBuilder, SlashCommandBuilder, TextDisplayBuilder,
    ThumbnailBuilder, escapeMarkdown
} = require('discord.js');
const { zonedParts, startOfDay, dateBefore, dayKey, dayLabel, parseDay, parseTimezone } = require('./dates');
const spotify = require('./spotify');

const CONFIG_PATH = path.join(__dirname, 'leaderboard-config.json');
const DB_PATH = path.join(__dirname, 'league.db');
const CHECK_MS = 30_000;
const ACCENT_COLOUR = 0x1db954;
const MESSAGE_MAX = 1000;
const TEXT_BUDGET = 3500; // a card holds 4000 characters of text in all
// With more songs than days, extra posts that day are spread out after the first, at most this far apart
const MAX_GAP_MINUTES = 6 * 60;

const CHANNEL_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement];

const commands = [
    new SlashCommandBuilder()
        .setName('recommend')
        .setDescription('Submit your song for the recommendation league, or change it')
        .setContexts(InteractionContextType.Guild)
        .addStringOption(opt => opt
            .setName('song')
            .setDescription('Search Spotify, or paste a Spotify track link')
            .setRequired(true)
            .setAutocomplete(true))
        .addStringOption(opt => opt
            .setName('message')
            .setDescription('Why you picked it, shown with the song')
            .setMaxLength(MESSAGE_MAX)),
    new SlashCommandBuilder()
        .setName('league')
        .setDescription('The recommendation league')
        .setContexts(InteractionContextType.Guild)
        .addSubcommand(sub => sub
            .setName('latest')
            .setDescription('Show the most recent recommendation'))
        .addSubcommand(sub => sub
            .setName('list')
            .setDescription('List every recommendation revealed so far, in this round or a past one')
            .addStringOption(opt => opt
                .setName('league')
                .setDescription('A past league or round (default: the current or latest one)')
                .setAutocomplete(true)))
        .addSubcommand(sub => sub
            .setName('status')
            .setDescription('Deadlines, how many have submitted, and your pick (only you see it)'))
        .addSubcommand(sub => sub
            .setName('withdraw')
            .setDescription('Take back your submission'))
        .addSubcommand(sub => sub
            .setName('start')
            .setDescription('Start a league (league admins only)')
            .addStringOption(opt => opt
                .setName('name')
                .setDescription('What the league is called')
                .setRequired(true)
                .setMaxLength(100))
            .addStringOption(opt => opt
                .setName('theme')
                .setDescription('Optional theme for the songs, like "songs for winter"')
                .setMaxLength(200))
            .addChannelOption(opt => opt
                .setName('channel')
                .setDescription('Where the songs are posted (default: this channel)')
                .addChannelTypes(...CHANNEL_TYPES))
            .addIntegerOption(opt => opt
                .setName('days')
                .setDescription('How long a round lasts in days, from the first day of submissions to the last song (default: 21)')
                .setMinValue(2)
                .setMaxValue(120))
            .addIntegerOption(opt => opt
                .setName('submit_days')
                .setDescription('How many of those days are for submitting; they close on the last one (default: 7)')
                .setMinValue(2)
                .setMaxValue(60))
            .addIntegerOption(opt => opt
                .setName('gap_days')
                .setDescription('Days between submissions closing and the first song, and the last song and next round (default: 1)')
                .setMinValue(0)
                .setMaxValue(7))
            .addStringOption(opt => opt
                .setName('time')
                .setDescription('Time of day songs are posted, like 10:00 or 18:30 (default: 10:00)'))
            .addBooleanOption(opt => opt
                .setName('repeat')
                .setDescription('Start a new round with the same settings when one finishes, until ended (default: yes)'))
            .addRoleOption(opt => opt
                .setName('role')
                .setDescription('A role to ping when the league starts, each song is revealed, and it ends (default: none)')))
        .addSubcommand(sub => sub
            .setName('end')
            .setDescription('End the current league now (league admins only)'))
        .addSubcommand(sub => sub
            .setName('advance')
            .setDescription('Close submissions, or reveal the next song, right now (league admins only)'))
        .addSubcommand(sub => sub
            .setName('edit')
            .setDescription('Change the running league; only the settings you give change (league admins only)')
            .addIntegerOption(opt => opt
                .setName('days')
                .setDescription('How long the whole league lasts, counted from the day it started')
                .setMinValue(2)
                .setMaxValue(120))
            .addIntegerOption(opt => opt
                .setName('submit_days')
                .setDescription('How many of those days are for submitting, while submissions are still open')
                .setMinValue(2)
                .setMaxValue(60))
            .addIntegerOption(opt => opt
                .setName('gap_days')
                .setDescription('Days between submissions closing and the first song, and the last song and next round')
                .setMinValue(0)
                .setMaxValue(7))
            .addStringOption(opt => opt
                .setName('time')
                .setDescription('Time of day songs are posted, like 10:00 or 18:30'))
            .addStringOption(opt => opt
                .setName('name')
                .setDescription('A new name')
                .setMaxLength(100))
            .addStringOption(opt => opt
                .setName('theme')
                .setDescription('A new theme, or "none" to remove it')
                .setMaxLength(200))
            .addChannelOption(opt => opt
                .setName('channel')
                .setDescription('Post from now on in this channel')
                .addChannelTypes(...CHANNEL_TYPES))
            .addRoleOption(opt => opt
                .setName('role')
                .setDescription('A role to ping from now on'))
            .addBooleanOption(opt => opt
                .setName('remove_role')
                .setDescription('Stop pinging a role'))
            .addBooleanOption(opt => opt
                .setName('repeat')
                .setDescription('Whether a new round starts when this one finishes')))
];

// ---- Storage ----

function openDatabase() {
    const db = new DatabaseSync(DB_PATH);
    db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS leagues (
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            guild_id     TEXT NOT NULL,
            channel_id   TEXT NOT NULL,
            name         TEXT NOT NULL,
            theme        TEXT,
            started_by   TEXT NOT NULL,
            started_at   INTEGER NOT NULL,
            submit_until INTEGER NOT NULL,  -- ms; the first song comes gap_days later at post_minute, or right away with 0
            last_day     TEXT NOT NULL,     -- YYYY-MM-DD, the last day songs are revealed
            post_minute  INTEGER NOT NULL,  -- minutes after midnight
            -- upcoming (the next round, waiting for its start time), submitting, revealing, done (every song
            -- revealed) or ended (stopped early by an admin)
            status       TEXT NOT NULL
            -- Added later, see below: repeat, round, days, submit_days, role_id, gap_days
        );
        CREATE TABLE IF NOT EXISTS submissions (
            league_id     INTEGER NOT NULL REFERENCES leagues (id),
            user_id       TEXT NOT NULL,
            track_id      TEXT NOT NULL,
            title         TEXT NOT NULL,
            artists       TEXT NOT NULL,
            album         TEXT NOT NULL,
            year          TEXT NOT NULL,
            image         TEXT,
            url           TEXT NOT NULL,
            message       TEXT,
            submitted_at  INTEGER NOT NULL,
            -- Set when submissions close
            reveal_order  INTEGER,
            reveal_at     INTEGER,
            -- Set once posted
            posted_id     TEXT,
            revealed_at   INTEGER,
            PRIMARY KEY (league_id, user_id)
        );
    `);
    // Repeating rounds: whether a new round starts when this one finishes, which round this is, and the
    // lengths it was started with, for the next round to copy. Added to databases made before this.
    const columns = db.prepare('PRAGMA table_info(leagues)').all().map(c => c.name);
    for (const [name, definition] of [['repeat', 'INTEGER NOT NULL DEFAULT 0'], ['round', 'INTEGER NOT NULL DEFAULT 1'],
        ['days', 'INTEGER'], ['submit_days', 'INTEGER'], ['role_id', 'TEXT'], ['gap_days', 'INTEGER NOT NULL DEFAULT 0']]) {
        if (!columns.includes(name)) db.exec(`ALTER TABLE leagues ADD COLUMN ${name} ${definition}`);
    }
    // The channel each song went out in, since /league edit can move a league to another channel
    if (!db.prepare('PRAGMA table_info(submissions)').all().some(c => c.name === 'posted_channel')) {
        db.exec('ALTER TABLE submissions ADD COLUMN posted_channel TEXT');
    }

    const q = (sql) => db.prepare(sql);
    const statements = {
        active: q(`SELECT * FROM leagues WHERE guild_id = ? AND status IN ('upcoming', 'submitting', 'revealing') ORDER BY id DESC LIMIT 1`),
        latestStarted: q(`SELECT * FROM leagues WHERE guild_id = ? AND status != 'upcoming' ORDER BY id DESC LIMIT 1`),
        allStarted: q(`SELECT * FROM leagues WHERE guild_id = ? AND status != 'upcoming' ORDER BY id DESC`),
        allActive: q(`SELECT * FROM leagues WHERE status IN ('upcoming', 'submitting', 'revealing')`),
        addLeague: q(`INSERT INTO leagues (guild_id, channel_id, name, theme, started_by, started_at, submit_until, last_day, post_minute,
                          status, repeat, round, days, submit_days, role_id, gap_days)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
        replan: q(`UPDATE leagues SET status = 'submitting', started_at = ?, submit_until = ?, last_day = ? WHERE id = ?`),
        remove: q(`DELETE FROM leagues WHERE id = ?`),
        setStatus: q(`UPDATE leagues SET status = ? WHERE id = ?`),
        submission: q(`SELECT * FROM submissions WHERE league_id = ? AND user_id = ?`),
        sameTrack: q(`SELECT user_id FROM submissions WHERE league_id = ? AND track_id = ? AND user_id != ?`),
        submit: q(`INSERT INTO submissions (league_id, user_id, track_id, title, artists, album, year, image, url, message, submitted_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT (league_id, user_id) DO UPDATE SET track_id = excluded.track_id, title = excluded.title,
                       artists = excluded.artists, album = excluded.album, year = excluded.year, image = excluded.image,
                       url = excluded.url, message = excluded.message, submitted_at = excluded.submitted_at`),
        withdraw: q(`DELETE FROM submissions WHERE league_id = ? AND user_id = ?`),
        count: q(`SELECT COUNT(*) AS n, COUNT(posted_id) AS revealed FROM submissions WHERE league_id = ?`),
        all: q(`SELECT * FROM submissions WHERE league_id = ? ORDER BY reveal_order, submitted_at`),
        schedule: q(`UPDATE submissions SET reveal_order = ?, reveal_at = ? WHERE league_id = ? AND user_id = ?`),
        due: q(`SELECT * FROM submissions WHERE league_id = ? AND posted_id IS NULL AND reveal_at <= ? ORDER BY reveal_order LIMIT 1`),
        next: q(`SELECT reveal_at FROM submissions WHERE league_id = ? AND posted_id IS NULL ORDER BY reveal_order LIMIT 1`),
        posted: q(`UPDATE submissions SET posted_id = ?, posted_channel = ?, revealed_at = ? WHERE league_id = ? AND user_id = ?`),
        edit: q(`UPDATE leagues SET name = ?, theme = ?, channel_id = ?, submit_until = ?, last_day = ?, post_minute = ?, repeat = ?,
                     role_id = ?, days = ?, submit_days = ?, gap_days = ? WHERE id = ?`),
        unrevealed: q(`SELECT user_id FROM submissions WHERE league_id = ? AND posted_id IS NULL ORDER BY reveal_order`),
        latestRevealed: q(`SELECT s.* FROM submissions s JOIN leagues l ON l.id = s.league_id
                           WHERE l.guild_id = ? AND s.posted_id IS NOT NULL ORDER BY s.revealed_at DESC LIMIT 1`),
        league: q(`SELECT * FROM leagues WHERE id = ?`)
    };
    return { db, ...statements };
}

// ---- Times ----

const ts = (ms, style) => `<t:${Math.floor(ms / 1000)}:${style}>`;
const addDays = (day, n) => dateBefore(day, { amount: -n, unit: 'day' });
const atMinute = (day, minute, timezone) => startOfDay(day, timezone) + minute * 60_000;
const daysBetween = (a, b) => Math.round((Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / 86_400_000);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function parseTime(text) {
    const match = String(text ?? '10:00').trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return null;
    return Number(match[1]) * 60 + Number(match[2]);
}

// The dates of a round whose first day is `startDay`: submissions close at the post time on the last of
// the submission days, the songs start `gap` days after that, and the last one comes on the last day.
// With the defaults, a round started on a Monday closes on Sunday, reveals from the next Monday to the
// Sunday two weeks later, and the next round starts the Monday after that.
function plan(startDay, { days, submitDays, postMinute }, timezone) {
    return {
        submitUntil: atMinute(addDays(startDay, submitDays - 1), postMinute, timezone),
        lastDay: addDays(startDay, days - 1)
    };
}
// The day of the first song: `gap` days after submissions close
const firstDay = (league, timezone) => addDays(zonedParts(league.submit_until, timezone), league.gap_days ?? 0);
// When the first song comes: at the post time, or right when submissions close with no gap
const firstReveal = (league, timezone) => league.gap_days
    ? atMinute(firstDay(league, timezone), league.post_minute, timezone) : league.submit_until;

// When each of `count` songs is revealed, in order: the first at `first`, the last on the last day, and the
// rest spread evenly between. With more songs than days, some days get several: the first at the usual
// time and the others a few hours apart after it.
function revealTimes({ first, last_day, post_minute }, count, timezone) {
    const league = { post_minute };
    const lastDay = parseDay(last_day);
    const days = [];
    for (let d = zonedParts(first, timezone); dayKey(d) <= dayKey(lastDay); d = addDays(d, 1)) days.push(d);
    if (!days.length) days.push(zonedParts(first, timezone)); // already past the last day, after downtime
    const times = [];
    if (count <= days.length) {
        for (let i = 0; i < count; i++) {
            const d = count === 1 ? 0 : Math.round(i * (days.length - 1) / (count - 1));
            times.push(atMinute(days[d], league.post_minute, timezone));
        }
    } else {
        const most = Math.ceil(count / days.length);
        const gap = Math.min(MAX_GAP_MINUTES, Math.floor((24 * 60 - 1 - league.post_minute) / (most - 1)));
        days.forEach((d, k) => {
            const today = Math.floor((k + 1) * count / days.length) - Math.floor(k * count / days.length);
            for (let j = 0; j < today; j++) times.push(atMinute(d, league.post_minute + j * gap, timezone));
        });
    }
    // Exactly at `first`, which isn't necessarily on a whole minute
    times[0] = first;
    return times;
}

function shuffle(list) {
    for (let i = list.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [list[i], list[j]] = [list[j], list[i]];
    }
    return list;
}

// ---- Cards ----

const lastfmPart = (text) => encodeURIComponent(text).replace(/%20/g, '+').replace(/\(/g, '%28').replace(/\)/g, '%29');
const lastfmUrl = (s) => `https://www.last.fm/music/${lastfmPart(s.artists.split(', ')[0])}/_/${lastfmPart(s.title)}`;
const quote = (text) => text.split('\n').map(line => `> ${line}`).join('\n');
const fit = (text, max) => text.length > max ? text.slice(0, max - 1) + '…' : text;
const text = (content) => new TextDisplayBuilder().setContent(content);
// A card as a message. With `ping` (a role ID) the role is mentioned above the card and notified; nothing
// else in a message ever pings, including the "Recommended by" mention.
const asMessage = (card, extraFlags = 0, ping = null) => ({
    flags: MessageFlags.IsComponentsV2 | extraFlags,
    components: ping ? [text(`<@&${ping}>`), card] : [card],
    allowedMentions: ping ? { roles: [ping] } : { parse: [] }
});

// One song as it's revealed. `next` is when the next one comes, null if this was the last, or undefined to
// say nothing (a league ended early).
function songCard(league, s, { number, total, next, preview = false }) {
    const card = new ContainerBuilder().setAccentColor(ACCENT_COLOUR);
    card.addTextDisplayComponents(text(preview
        ? `-# 🎧 ${escapeMarkdown(leagueName(league))} · preview of your pick`
        : `-# 🎧 ${escapeMarkdown(leagueName(league))} · recommendation ${number} of ${total}`));

    const details = [escapeMarkdown(s.album), s.year].filter(Boolean).join(' · ');
    const top = text(`## ${escapeMarkdown(s.title)}\n**${escapeMarkdown(s.artists)}**` + (details ? `\n${details}` : ''));
    if (s.image) {
        card.addSectionComponents(new SectionBuilder().addTextDisplayComponents(top)
            .setThumbnailAccessory(new ThumbnailBuilder().setURL(s.image)));
    } else {
        card.addTextDisplayComponents(top);
    }

    card.addSeparatorComponents(new SeparatorBuilder());
    card.addTextDisplayComponents(text(s.message
        ? `Recommended by <@${s.user_id}>:\n${quote(fit(s.message, MESSAGE_MAX))}`
        : `Recommended by <@${s.user_id}>`));
    if (!preview && next !== undefined) {
        card.addTextDisplayComponents(text(next ? `-# Next recommendation ${ts(next, 'R')}`
            : league.repeat ? '-# That was the last one this round!' : '-# That was the last one!'));
    }
    card.addActionRowComponents(new ActionRowBuilder().addComponents(
        new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Spotify').setURL(s.url),
        new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Last.fm').setURL(lastfmUrl(s))));
    return card;
}

// The revealed songs as a numbered list, cut short if it won't fit in a card
function songList(league, revealed) {
    const lines = revealed.map((s, i) => {
        const link = s.posted_id
            ? ` · [post](https://discord.com/channels/${league.guild_id}/${s.posted_channel ?? league.channel_id}/${s.posted_id})` : '';
        return `**${i + 1}.** ${escapeMarkdown(s.title)} — ${escapeMarkdown(s.artists)} · <@${s.user_id}>${link}`;
    });
    const kept = [];
    let length = 0;
    for (const line of lines) {
        if (length + line.length + 1 > TEXT_BUDGET) break;
        kept.push(line);
        length += line.length + 1;
    }
    if (kept.length < lines.length) kept.push(`…and ${lines.length - kept.length} more`);
    return kept.join('\n');
}

// The name shown, with the round for a repeating league
const leagueName = (league) => league.repeat ? `${league.name} · Round ${league.round}` : league.name;
const leagueTitle = (league) => `**${escapeMarkdown(leagueName(league))}**` + (league.theme ? ` · *${escapeMarkdown(league.theme)}*` : '');

// ---- Setup ----

module.exports = function setupLeague(client, log) {
    if (!process.env.SPOTIFY_CLIENT_ID || !process.env.SPOTIFY_REFRESH_TOKEN) {
        log.warn('Recommendation league disabled: it needs the Spotify settings in .env');
        return [];
    }
    const store = openDatabase();

    // Read on each use, so config edits apply without a restart. A broken config is logged once.
    let lastConfigError = null;
    function readConfig() {
        try {
            const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
            lastConfigError = null;
            return {
                admins: (config.league?.admins ?? []).map(a => String(a).toLowerCase()),
                timezone: parseTimezone(config.timezone)
            };
        } catch (err) {
            if (err.message !== lastConfigError) log.error(`League: could not read ${path.basename(CONFIG_PATH)}: ${err.message}`);
            lastConfigError = err.message;
            return { admins: [], timezone: null };
        }
    }
    const isAdmin = (user) => readConfig().admins.some(a => a === user.id || a === user.username.toLowerCase());

    const ephemeral = (interaction, content) => (interaction.deferred || interaction.replied
        ? interaction.editReply({ content })
        : interaction.reply({ content, flags: MessageFlags.Ephemeral }));

    // ---- /recommend ----

    async function resolveTrack(input) {
        const id = spotify.trackIdFrom(input);
        if (id) return spotify.getTrack(id);
        return (await spotify.searchTracks(input, 1))[0] ?? null;
    }

    async function recommend(interaction) {
        const league = store.active.get(interaction.guildId);
        if (!league) return ephemeral(interaction, "There's no recommendation league running right now.");
        if (league.status === 'upcoming') {
            return ephemeral(interaction, `${leagueTitle(league)} starts ${ts(league.started_at, 'R')}, you can submit then.`);
        }
        if (league.status !== 'submitting' || Date.now() >= league.submit_until) {
            return ephemeral(interaction, `Submissions for ${leagueTitle(league)} have closed.`);
        }

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const track = await resolveTrack(interaction.options.getString('song'));
        if (!track) return ephemeral(interaction, "Couldn't find that song on Spotify. Pick one from the list as you type, or paste a Spotify track link.");
        if (store.sameTrack.get(league.id, track.id, interaction.user.id)) {
            return ephemeral(interaction, `Someone already picked **${escapeMarkdown(track.title)}** for this league, choose a different song.`);
        }

        const previous = store.submission.get(league.id, interaction.user.id);
        const message = interaction.options.getString('message')?.trim() || null;
        store.submit.run(league.id, interaction.user.id, track.id, track.title, track.artists, track.album, track.year,
            track.image, track.url, message, Date.now());
        log.info(`League: ${interaction.user.username} ${previous ? 'changed their pick' : 'submitted'} for "${league.name}"`);

        const saved = store.submission.get(league.id, interaction.user.id);
        const note = text(`${previous ? 'Your pick is updated' : 'Your pick is in'}! You can change it with \`/recommend\` until `
            + `${ts(league.submit_until, 'f')}. This is how it will look:`);
        const card = songCard(league, saved, { preview: true });
        await interaction.editReply({
            flags: MessageFlags.IsComponentsV2, components: [new ContainerBuilder().addTextDisplayComponents(note), card],
            allowedMentions: { parse: [] }
        });
    }

    async function songChoices(interaction) {
        const typed = interaction.options.getFocused().trim();
        if (typed.length < 2) return interaction.respond([]);
        try {
            const id = spotify.trackIdFrom(typed);
            const tracks = id ? [await spotify.getTrack(id)].filter(Boolean) : await spotify.searchTracks(typed);
            await interaction.respond(tracks.slice(0, 25).map(t => ({
                name: fit(`${t.title} — ${t.artists}` + (t.album ? ` (${t.album})` : ''), 100),
                value: t.id
            })));
        } catch (err) {
            log.warn(`League: song search failed: ${err.message}`);
            await interaction.respond([]).catch(() => {});
        }
    }

    // ---- /league ----

    async function start(interaction) {
        if (!isAdmin(interaction.user)) {
            return ephemeral(interaction, readConfig().admins.length
                ? 'Only league admins can start a league.'
                : 'No league admins are set up yet. Add user IDs to "league": { "admins": [...] } in leaderboard-config.json.');
        }
        const existing = store.active.get(interaction.guildId);
        if (existing) return ephemeral(interaction, `${leagueTitle(existing)} is still running. End it with \`/league end\` first.`);

        const days = interaction.options.getInteger('days') ?? 21;
        const submitDays = interaction.options.getInteger('submit_days') ?? 7;
        const gap = interaction.options.getInteger('gap_days') ?? 1;
        if (submitDays + gap > days) {
            return ephemeral(interaction, `With ${plural(submitDays, 'day')} to submit and ${plural(gap, 'gap day')}, \`days\` has to be at least `
                + `${submitDays + gap}, so there's a day left to reveal songs.`);
        }
        const postMinute = parseTime(interaction.options.getString('time') ?? '10:00');
        if (postMinute === null) return ephemeral(interaction, 'The time should be like 10:00 or 18:30.');

        const channel = interaction.options.getChannel('channel') ?? interaction.channel;
        const me = interaction.guild.members.me;
        if (!channel?.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) {
            return ephemeral(interaction, `I can't post in ${channel ?? 'that channel'}. I need View Channel and Send Messages there.`);
        }

        const role = interaction.options.getRole('role');
        if (role?.id === interaction.guildId) return ephemeral(interaction, "Pick a role to ping, @everyone can't be used.");

        const league = await createLeague({
            guildId: interaction.guildId, channel, startedBy: interaction.user.id,
            name: interaction.options.getString('name').trim(),
            theme: interaction.options.getString('theme')?.trim() || null,
            days, submitDays, gap, postMinute, repeat: interaction.options.getBoolean('repeat') ?? true, round: 1, roleId: role?.id ?? null
        });
        log.info(`League: started by ${interaction.user.username}` + (role ? `, pinging @${role.name}` : ''));
        return ephemeral(interaction, `Started ${leagueTitle(league)} in ${channel}.`
            + (league.repeat ? ' A new round will start each time one finishes, until you use `/league end`.' : '')
            + pingWarning(role, channel));
    }

    // A role that isn't set as mentionable only gets notified if the bot may mention all roles
    function pingWarning(role, channel) {
        if (!role || role.mentionable || channel.permissionsFor(channel.guild.members.me)?.has(PermissionFlagsBits.MentionEveryone)) return '';
        return `\n⚠️ ${role} isn't set as mentionable and I don't have the **Mention @everyone, @here and All Roles** `
            + "permission, so its pings won't notify anyone. A server admin can fix either.";
    }

    // Changes a running league. Days are counted from the day it started, like /league start. While songs
    // are being revealed, a new length or time re-spreads the songs still to come, from the next post time.
    // A round that hasn't started yet (waiting after the last one) can be edited too.
    async function edit(interaction) {
        if (!isAdmin(interaction.user)) return ephemeral(interaction, 'Only league admins can edit a league.');
        const o = interaction.options;
        const given = ['name', 'theme', 'channel', 'days', 'submit_days', 'gap_days', 'time', 'repeat', 'role', 'remove_role']
            .filter(k => o.get(k) !== null);
        if (!given.length) return ephemeral(interaction, 'Give at least one setting to change.');

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        await running; // let a check that's already posting finish first
        const league = store.active.get(interaction.guildId);
        if (!league) return ephemeral(interaction, "There's no league running.");

        const { timezone } = readConfig();
        const now = Date.now();
        const startDay = zonedParts(league.started_at, timezone);
        const today = zonedParts(now, timezone);
        const upcoming = league.status === 'upcoming';
        const submitting = upcoming || league.status === 'submitting';
        // Leagues from before the lengths were saved work them out from their dates
        const days = o.getInteger('days') ?? league.days ?? daysBetween(startDay, parseDay(league.last_day)) + 1;
        const submitDays = o.getInteger('submit_days') ?? league.submit_days ?? daysBetween(startDay, zonedParts(league.submit_until, timezone)) + 1;
        const gap = o.getInteger('gap_days') ?? league.gap_days ?? 0;
        const postMinute = o.getString('time') !== null ? parseTime(o.getString('time')) : league.post_minute;
        if (postMinute === null) return ephemeral(interaction, 'The time should be like 10:00 or 18:30.');
        if (!submitting && o.getInteger('submit_days') !== null) {
            return ephemeral(interaction, 'Submissions have already closed, so `submit_days` can\'t change.');
        }

        const lastDay = addDays(startDay, days - 1);
        let submitUntil = league.submit_until;
        let nextPost = null;
        if (submitting) {
            if (o.getInteger('submit_days') !== null || o.getString('time') !== null) {
                submitUntil = plan(startDay, { days, submitDays, postMinute }, timezone).submitUntil;
                if (!upcoming && submitUntil <= now) {
                    return ephemeral(interaction, `That would close submissions ${ts(submitUntil, 'R')}, which has already passed. `
                        + 'Use `/league advance` to close them now.');
                }
            }
            const first = addDays(zonedParts(submitUntil, timezone), gap);
            if (dayKey(first) > dayKey(lastDay)) {
                return ephemeral(interaction, `Then the first song would come ${dayLabel(first)}, after the last day, ${dayLabel(lastDay)}. `
                    + 'Give it more `days`, or fewer `submit_days` or `gap_days`.');
            }
        } else if (o.getInteger('days') !== null || o.getString('time') !== null) {
            // The songs still to come start at the next post time
            nextPost = atMinute(today, postMinute, timezone);
            if (nextPost <= now) nextPost = atMinute(addDays(today, 1), postMinute, timezone);
            if (dayKey(zonedParts(nextPost, timezone)) > dayKey(lastDay)) {
                return ephemeral(interaction, `With ${days} days the league would end ${dayLabel(lastDay)}, before the next post time `
                    + `${ts(nextPost, 'f')}. Give it more days.`);
            }
        }
        // A round that's waiting to start moves with a new time of day
        const startedAt = upcoming ? atMinute(startDay, postMinute, timezone) : league.started_at;

        let channel = interaction.guild.channels.cache.get(league.channel_id);
        if (o.getChannel('channel')) {
            channel = o.getChannel('channel');
            if (!channel.permissionsFor(interaction.guild.members.me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) {
                return ephemeral(interaction, `I can't post in ${channel}. I need View Channel and Send Messages there.`);
            }
        }
        const role = o.getRole('role');
        if (role?.id === interaction.guildId) return ephemeral(interaction, "Pick a role to ping, @everyone can't be used.");
        const roleId = o.getBoolean('remove_role') ? null : role?.id ?? league.role_id;
        const theme = o.getString('theme') === null ? league.theme
            : ['none', '-', ''].includes(o.getString('theme').trim().toLowerCase()) ? null : o.getString('theme').trim();

        store.db.exec('BEGIN');
        try {
            store.edit.run(o.getString('name')?.trim() || league.name, theme, channel?.id ?? league.channel_id, submitUntil, dayKey(lastDay),
                postMinute, (o.getBoolean('repeat') ?? Boolean(league.repeat)) ? 1 : 0, roleId, days, submitDays, gap, league.id);
            if (upcoming) store.db.prepare('UPDATE leagues SET started_at = ? WHERE id = ?').run(startedAt, league.id);
            if (nextPost) {
                const remaining = store.unrevealed.all(league.id);
                const times = revealTimes({ first: nextPost, last_day: dayKey(lastDay), post_minute: postMinute }, remaining.length, timezone);
                remaining.forEach((s, i) => store.db.prepare('UPDATE submissions SET reveal_at = ? WHERE league_id = ? AND user_id = ?')
                    .run(times[i], league.id, s.user_id));
            }
            store.db.exec('COMMIT');
        } catch (err) {
            store.db.exec('ROLLBACK');
            throw err;
        }
        const edited = store.league.get(league.id);
        log.info(`League: ${interaction.user.username} edited "${leagueName(edited)}": ${given.join(', ')}`);

        // Tell everyone when the dates move, or where the league went. A round that hasn't started has
        // nothing to tell yet.
        const notes = [];
        if (league.status === 'submitting' && (submitUntil !== league.submit_until || dayKey(lastDay) !== league.last_day || gap !== league.gap_days)) {
            notes.push(`Submissions now close ${ts(submitUntil, 'f')} (${ts(submitUntil, 'R')}), and songs are revealed `
                + `from ${ts(firstReveal(edited, timezone), 'F')} until ${dayLabel(lastDay)}.`);
        } else if (nextPost) {
            const left = store.unrevealed.all(league.id).length;
            if (left) notes.push(`The ${left === 1 ? 'last song is' : `other ${left} songs are`} now revealed until ${dayLabel(lastDay)}, the next one ${ts(nextPost, 'R')}.`);
        }
        if (!upcoming && channel && channel.id !== league.channel_id) notes.push('The league is posted in this channel from now on.');
        if (notes.length && channel) {
            await channel.send(asMessage(new ContainerBuilder().setAccentColor(ACCENT_COLOUR).addTextDisplayComponents(
                text(`### 📅 ${escapeMarkdown(leagueName(edited))} has changed\n${notes.join('\n')}`)))).catch(err => log.error(`League: couldn't post the change: ${err.message}`));
        }

        const settings = [
            `**${escapeMarkdown(leagueName(edited))}**` + (edited.theme ? ` · *${escapeMarkdown(edited.theme)}*` : ''),
            `Posted in <#${edited.channel_id}> at ${String(Math.floor(postMinute / 60)).padStart(2, '0')}:${String(postMinute % 60).padStart(2, '0')}`
                + (edited.role_id ? `, pinging <@&${edited.role_id}>` : ', no role pinged'),
            ...(upcoming ? [`Starts ${ts(startedAt, 'F')}`] : []),
            submitting ? `Submissions close ${ts(submitUntil, 'F')}` : 'Submissions are closed',
            gap ? `Songs start ${plural(gap, 'day')} after submissions close` : 'Songs start as soon as submissions close',
            `Last day ${dayLabel(lastDay)} (${days} days in all)`
                + (edited.repeat ? `, then the next round starts ${gap ? `${plural(gap, 'day')} later` : 'right away'}` : '')
        ];
        return ephemeral(interaction, `Updated. The league is now:\n${settings.join('\n')}`
            + (role ? pingWarning(role, channel ?? interaction.channel) : ''));
    }

    // A new league, or the next round of a repeating one. It starts now, or with `startAt` it waits until
    // then (the next round, after the gap) and is announced when it starts.
    async function createLeague({ guildId, channel, startedBy, name, theme, days, submitDays, gap, postMinute, repeat, round, roleId, startAt = null }) {
        const { timezone } = readConfig();
        const startedAt = startAt ?? Date.now();
        const { submitUntil, lastDay } = plan(zonedParts(startedAt, timezone), { days, submitDays, postMinute }, timezone);
        const { lastInsertRowid } = store.addLeague.run(guildId, channel.id, name, theme, startedBy, startedAt, submitUntil,
            dayKey(lastDay), postMinute, startAt ? 'upcoming' : 'submitting', repeat ? 1 : 0, round, days, submitDays, roleId ?? null, gap);
        const league = store.league.get(Number(lastInsertRowid));
        if (startAt) {
            log.info(`League: "${leagueName(league)}" starts ${new Date(startAt).toISOString()}`);
            return league;
        }
        await announce(league, channel, timezone);
        return league;
    }

    // A round that was waiting starts. If it's late enough that submissions would already be closed (the
    // bot was down), or an admin starts it early with /league advance, its dates count from today instead.
    async function startRound(league, channel, timezone, { now = false } = {}) {
        if (now || league.submit_until <= Date.now()) {
            const { submitUntil, lastDay } = plan(zonedParts(Date.now(), timezone),
                { days: league.days, submitDays: league.submit_days, postMinute: league.post_minute }, timezone);
            store.replan.run(Date.now(), submitUntil, dayKey(lastDay), league.id);
        } else {
            store.replan.run(league.started_at, league.submit_until, league.last_day, league.id);
        }
        await announce(store.league.get(league.id), channel, timezone);
    }

    async function announce(league, channel, timezone) {
        const lastDay = parseDay(league.last_day);
        log.info(`League: "${leagueName(league)}" is open in #${channel.name}, submissions until `
            + `${new Date(league.submit_until).toISOString()}, last day ${league.last_day}`);
        const next = league.gap_days
            ? ` The next round starts ${ts(atMinute(addDays(lastDay, league.gap_days), league.post_minute, timezone), 'D')}.`
            : ' Then the next round starts.';
        const announcement = new ContainerBuilder().setAccentColor(ACCENT_COLOUR).addTextDisplayComponents(text(
            `## 🎧 ${escapeMarkdown(leagueName(league))} has started!\n`
            + (league.theme ? `**Theme:** ${escapeMarkdown(league.theme)}\n` : '')
            + `\nPick **one song** to recommend to everyone with \`/recommend\`, and add a message saying why. `
            + `Nobody sees your pick until it's revealed, and you can change it until submissions close `
            + `${ts(league.submit_until, 'F')} (${ts(league.submit_until, 'R')}).\n\n`
            + (league.gap_days
                ? `After that the songs are revealed here one at a time, from ${ts(firstReveal(league, timezone), 'D')} until ${dayLabel(lastDay)}.`
                : `After that the songs are revealed here one at a time, spread out until ${dayLabel(lastDay)}.`)
            + (league.repeat ? next : '')));
        try {
            await channel.send(asMessage(announcement, 0, league.role_id));
        } catch (err) {
            log.error(`League: couldn't post the announcement: ${err.message}`);
        }
    }

    async function end(interaction) {
        if (!isAdmin(interaction.user)) return ephemeral(interaction, 'Only league admins can end a league.');
        const league = store.active.get(interaction.guildId);
        if (!league) return ephemeral(interaction, "There's no league running.");
        const channel = interaction.guild.channels.cache.get(league.channel_id);
        if (league.status === 'upcoming') {
            // The next round never started, so it goes away rather than being listed as ended
            store.remove.run(league.id);
            log.info(`League: "${league.name}" ended by ${interaction.user.username} before round ${league.round}`);
            await channel?.send(asMessage(new ContainerBuilder().setAccentColor(ACCENT_COLOUR).addTextDisplayComponents(
                text(`## 🎧 ${escapeMarkdown(league.name)} has ended
There won't be any more rounds.`)), 0, league.role_id)).catch(() => {});
            return ephemeral(interaction, `Ended **${escapeMarkdown(league.name)}**, round ${league.round} won't start.`);
        }
        store.setStatus.run('ended', league.id);
        log.info(`League: "${league.name}" ended early by ${interaction.user.username}`);
        const { revealed, n } = store.count.get(league.id);
        await channel?.send(asMessage(new ContainerBuilder().setAccentColor(ACCENT_COLOUR).addTextDisplayComponents(
            text(`## 🎧 ${escapeMarkdown(leagueName(league))} has ended` + (n ? `\n${revealed} of ${n} songs were revealed.` : '')
                + (league.repeat ? `\nThere won't be any more rounds.` : ''))), 0, league.role_id)).catch(() => {});
        return ephemeral(interaction, `Ended ${leagueTitle(league)}` + (league.repeat ? ', and no new round will start.' : '.'));
    }

    async function status(interaction) {
        const league = store.active.get(interaction.guildId);
        if (!league) return ephemeral(interaction, "There's no recommendation league running right now.");
        const { n, revealed } = store.count.get(league.id);
        const lines = [leagueTitle(league), `Songs are posted in <#${league.channel_id}>.`];
        const { timezone } = readConfig();
        if (league.status === 'upcoming') {
            lines.push(`This round starts ${ts(league.started_at, 'F')} (${ts(league.started_at, 'R')}), `
                + `and submissions close ${ts(league.submit_until, 'F')}.`);
        } else if (league.status === 'submitting') {
            lines.push(`Submissions close ${ts(league.submit_until, 'F')} (${ts(league.submit_until, 'R')}), `
                + `and the first song comes ${ts(firstReveal(league, timezone), 'F')}. `
                + `${n} ${n === 1 ? 'person has' : 'people have'} submitted so far.`);
            const mine = store.submission.get(league.id, interaction.user.id);
            lines.push(mine
                ? `Your pick: **${escapeMarkdown(mine.title)}** by ${escapeMarkdown(mine.artists)}. Change it with \`/recommend\`, or take it back with \`/league withdraw\`.`
                : "You haven't submitted a song yet. Use `/recommend`.");
        } else {
            const next = store.next.get(league.id)?.reveal_at;
            lines.push(`${revealed} of ${n} songs revealed` + (next ? `, next one ${ts(next, 'R')}.` : '.'));
        }
        if (league.repeat && league.status !== 'upcoming') {
            lines.push(league.gap_days
                ? `The next round starts ${ts(atMinute(addDays(parseDay(league.last_day), league.gap_days), league.post_minute, timezone), 'F')}.`
                : 'A new round starts when this one finishes.');
        }
        return ephemeral(interaction, lines.join('\n'));
    }

    async function withdraw(interaction) {
        const league = store.active.get(interaction.guildId);
        if (league?.status !== 'submitting') return ephemeral(interaction, "There's no league taking submissions right now.");
        const { changes } = store.withdraw.run(league.id, interaction.user.id);
        return ephemeral(interaction, changes ? 'Your pick is withdrawn.' : "You hadn't submitted a song.");
    }

    async function latest(interaction) {
        const s = store.latestRevealed.get(interaction.guildId);
        if (!s) return ephemeral(interaction, 'No recommendations have been revealed yet.');
        const league = store.league.get(s.league_id);
        const { n } = store.count.get(league.id);
        const next = league.status === 'ended' ? undefined
            : league.status === 'revealing' ? store.next.get(league.id)?.reveal_at ?? null : null;
        await interaction.reply(asMessage(songCard(league, s, { number: s.reveal_order, total: n, next })));
    }

    async function list(interaction) {
        const chosen = interaction.options.getString('league');
        let league;
        if (chosen) {
            league = store.league.get(Number(chosen));
            if (league?.guild_id !== interaction.guildId || league.status === 'upcoming') return ephemeral(interaction, 'Pick a league from the list as you type.');
        } else {
            league = store.latestStarted.get(interaction.guildId);
        }
        // Songs that were never revealed (a league ended early, or still to come) stay hidden
        const revealed = league ? store.all.all(league.id).filter(s => s.posted_id) : [];
        if (!revealed.length) {
            return ephemeral(interaction, league ? `No songs were revealed in ${leagueTitle(league)}${league.status === 'submitting' || league.status === 'revealing' ? ' yet' : ''}.`
                : 'No recommendations have been revealed yet.');
        }
        const { n } = store.count.get(league.id);
        const when = `${dayLabel(zonedParts(league.started_at, readConfig().timezone))} to ${dayLabel(parseDay(league.last_day))}`;
        const card = new ContainerBuilder().setAccentColor(ACCENT_COLOUR).addTextDisplayComponents(
            text(`## 🎧 ${escapeMarkdown(leagueName(league))}` + (league.theme ? `\n*${escapeMarkdown(league.theme)}*` : '')
                + `\n-# ${when} · ${revealed.length === n ? `${n} songs` : `${revealed.length} of ${n} revealed`}`),
            text(songList(league, revealed)));
        await interaction.reply(asMessage(card));
    }

    // Every league and round in the server, newest first, for /league list
    async function leagueChoices(interaction) {
        const typed = interaction.options.getFocused().trim().toLowerCase();
        const { timezone } = readConfig();
        const statusLabel = { submitting: 'taking submissions', revealing: 'revealing', done: 'finished', ended: 'ended early' };
        const choices = store.allStarted.all(interaction.guildId)
            .map(l => {
                const started = zonedParts(l.started_at, timezone);
                const month = new Date(Date.UTC(started.year, started.month - 1, 1)).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', year: 'numeric' });
                return { name: fit(`${leagueName(l)} · ${month} · ${statusLabel[l.status] ?? l.status}`, 100), value: String(l.id) };
            })
            .filter(c => c.name.toLowerCase().includes(typed))
            .slice(0, 25);
        await interaction.respond(choices);
    }

    // ---- The schedule ----

    const warned = new Set();
    function warnOnce(message) {
        if (warned.has(message)) return;
        warned.add(message);
        log.warn(message);
    }

    // When submissions close: shuffle the songs and give each a time
    async function closeSubmissions(league, channel, timezone) {
        const songs = shuffle(store.all.all(league.id));
        if (!songs.length) {
            store.setStatus.run('done', league.id);
            log.info(`League: "${leagueName(league)}" closed with no submissions` + (league.repeat ? ', so it stops repeating' : ''));
            // A repeating league stops here, rather than announcing round after round that nobody plays
            await channel.send(asMessage(new ContainerBuilder().setAccentColor(ACCENT_COLOUR).addTextDisplayComponents(
                text(`## 🎧 ${escapeMarkdown(leagueName(league))}\nSubmissions are closed, but nobody recommended a song, `
                    + (league.repeat ? 'so the league is taking a break. A league admin can start a new one with `/league start`.' : "so that's it for this one."))),
                0, league.role_id));
            return;
        }
        const first = firstReveal(league, timezone);
        const times = revealTimes({ first, last_day: league.last_day, post_minute: league.post_minute }, songs.length, timezone);
        store.db.exec('BEGIN');
        try {
            songs.forEach((s, i) => store.schedule.run(i + 1, times[i], league.id, s.user_id));
            store.setStatus.run('revealing', league.id);
            store.db.exec('COMMIT');
        } catch (err) {
            store.db.exec('ROLLBACK');
            throw err;
        }
        log.info(`League: "${league.name}" closed with ${songs.length} songs, revealed until ${league.last_day}`);
        const days = Math.max(1, daysBetween(zonedParts(first, timezone), parseDay(league.last_day)) + 1);
        const every = days / songs.length;
        const pace = every >= 1.5 ? `about one every ${Math.round(every)} days`
            : every >= 1 ? 'one a day' : `about ${Math.ceil(1 / every)} a day`;
        await channel.send(asMessage(new ContainerBuilder().setAccentColor(ACCENT_COLOUR).addTextDisplayComponents(text(
            `## 🎧 Submissions for ${escapeMarkdown(leagueName(league))} are closed\n`
            + `${songs.length} ${songs.length === 1 ? 'song was' : 'songs were'} recommended. They'll be revealed here ${pace}, `
            + `in a random order, until ${dayLabel(parseDay(league.last_day))}. `
            + (first > Date.now() ? `The first one comes ${ts(first, 'F')} (${ts(first, 'R')}).` : "Here's the first one!")))));
    }

    async function reveal(league, s, channel) {
        const { n } = store.count.get(league.id);
        const following = store.db.prepare(`SELECT reveal_at FROM submissions WHERE league_id = ? AND posted_id IS NULL
            AND reveal_order > ? ORDER BY reveal_order LIMIT 1`).get(league.id, s.reveal_order)?.reveal_at ?? null;
        const sent = await channel.send(asMessage(songCard(league, s, { number: s.reveal_order, total: n, next: following }), 0, league.role_id));
        store.posted.run(sent.id, channel.id, Date.now(), league.id, s.user_id);
        log.info(`League: revealed ${s.reveal_order}/${n} of "${league.name}"`);
    }

    async function finish(league, channel, timezone) {
        store.setStatus.run('done', league.id);
        const songs = store.all.all(league.id);
        log.info(`League: "${leagueName(league)}" is over`);
        // The next round, with the same settings, `gap_days` after the last day (or right away with no gap).
        // Leagues from before rounds existed don't have their lengths.
        const repeating = league.repeat && league.days && league.submit_days;
        const startAt = repeating && league.gap_days
            ? atMinute(addDays(parseDay(league.last_day), league.gap_days), league.post_minute, timezone) : null;

        // A failed post doesn't stop the next round from starting
        const wrap = new ContainerBuilder().setAccentColor(ACCENT_COLOUR).addTextDisplayComponents(
            text(`## 🏁 That's a wrap on ${escapeMarkdown(leagueName(league))}!\nHere are all ${songs.length} recommendations:`),
            text(songList(league, songs)));
        if (startAt && startAt > Date.now()) wrap.addTextDisplayComponents(text(`-# Round ${league.round + 1} starts ${ts(startAt, 'F')} (${ts(startAt, 'R')})`));
        await channel.send(asMessage(wrap, 0, league.role_id)).catch(err => log.error(`League: couldn't post the wrap-up: ${err.message}`));

        if (repeating) {
            await createLeague({
                guildId: league.guild_id, channel, startedBy: league.started_by, name: league.name, theme: league.theme,
                days: league.days, submitDays: league.submit_days, gap: league.gap_days ?? 0, postMinute: league.post_minute,
                repeat: true, round: league.round + 1, roleId: league.role_id, startAt
            });
        }
    }

    async function tick() {
        const { timezone } = readConfig();
        for (const league of store.allActive.all()) {
            const guild = client.guilds.cache.get(league.guild_id);
            if (!guild) continue;
            const channel = guild.channels.cache.get(league.channel_id);
            if (!channel) {
                warnOnce(`League: the channel for "${league.name}" is gone, so nothing can be posted`);
                continue;
            }
            try {
                if (league.status === 'upcoming') {
                    if (Date.now() >= league.started_at) await startRound(league, channel, timezone);
                    continue;
                }
                if (league.status === 'submitting' && Date.now() >= league.submit_until) {
                    await closeSubmissions(league, channel, timezone);
                    league.status = store.league.get(league.id).status;
                }
                if (league.status !== 'revealing') continue;
                // One per check, so after downtime the missed songs come out 30 seconds apart rather than all at once
                const due = store.due.get(league.id, Date.now());
                if (due) await reveal(league, due, channel);
                const { n, revealed } = store.count.get(league.id);
                if (revealed === n) await finish(league, channel, timezone);
            } catch (err) {
                warnOnce(`League: posting for "${league.name}" failed: ${err.message}`);
            }
        }
    }

    // One check at a time, whether from the timer or /league advance
    let running = null;
    function runTick() {
        running ??= tick().finally(() => { running = null; });
        return running;
    }
    client.once(Events.ClientReady, () => {
        setInterval(() => { runTick().catch(err => log.error(`League check failed: ${err.message}`)); }, CHECK_MS).unref();
    });

    // Does the next timed step now: starts a round that's waiting, closes submissions, or reveals the next
    // song (and after the last one, the wrap-up and next round follow). Handy for closing early once
    // everyone has picked, and for testing.
    async function advance(interaction) {
        if (!isAdmin(interaction.user)) return ephemeral(interaction, 'Only league admins can do that.');
        const league = store.active.get(interaction.guildId);
        if (!league) return ephemeral(interaction, "There's no league running.");
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        await running; // let a check that's already posting finish first
        const now = Date.now();
        let done;
        if (league.status === 'upcoming') {
            const channel = interaction.guild.channels.cache.get(league.channel_id);
            if (!channel) return ephemeral(interaction, "The league's channel is gone.");
            await startRound(league, channel, readConfig().timezone, { now: true });
            return ephemeral(interaction, `Started round ${league.round}, its dates now count from today.`);
        } else if (league.status === 'submitting') {
            store.db.prepare('UPDATE leagues SET submit_until = ? WHERE id = ?').run(now, league.id);
            done = 'Closed submissions' + (league.gap_days ? '. The first song waits for its day, use this again to post it now' : '');
        } else {
            const next = store.db.prepare(`SELECT user_id, reveal_order FROM submissions WHERE league_id = ? AND posted_id IS NULL
                ORDER BY reveal_order LIMIT 1`).get(league.id);
            if (!next) return ephemeral(interaction, 'Every song has already been revealed.');
            store.db.prepare('UPDATE submissions SET reveal_at = ? WHERE league_id = ? AND user_id = ?').run(now, league.id, next.user_id);
            done = `Revealed song ${next.reveal_order}`;
        }
        log.info(`League: ${interaction.user.username} used /league advance on "${leagueName(league)}"`);
        await runTick();
        return ephemeral(interaction, `${done}.`);
    }

    const handlers = { latest, list, status, withdraw, start, end, advance, edit };
    client.on(Events.InteractionCreate, async (interaction) => {
        if (!['recommend', 'league'].includes(interaction.commandName)) return;
        if (interaction.isAutocomplete()) {
            if (interaction.commandName === 'recommend') await songChoices(interaction);
            else await leagueChoices(interaction).catch(err => log.warn(`League: league list failed: ${err.message}`));
            return;
        }
        if (!interaction.isChatInputCommand()) return;
        const name = interaction.commandName === 'recommend' ? 'recommend' : interaction.options.getSubcommand();
        try {
            await (name === 'recommend' ? recommend : handlers[name])(interaction);
        } catch (err) {
            log.error(`/${interaction.commandName} ${name === 'recommend' ? '' : name} failed: ${err.message}`);
            await ephemeral(interaction, 'Something went wrong, try again in a bit.').catch(() => {});
        }
    });

    log.info('Recommendation league enabled');
    return commands;
};

// For testing
module.exports.revealTimes = revealTimes;
module.exports.lastfmUrl = lastfmUrl;
