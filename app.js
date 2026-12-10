require('dotenv').config();

const { ChannelType, Client, Events, GatewayIntentBits, Partials } = require('discord.js');
const setupLeaderboard = require('./leaderboard');
const setupRed = require('./red');
const setupLeague = require('./league');

const ADDED_REACT = process.env.ADDED_REACT || String.fromCodePoint(0x2795);
const DUPLICATE_REACT = process.env.DUPLICATE_REACT || String.fromCodePoint(0x267B);

const log = {
    timestamp: () => new Date().toISOString().replace('T', ' ').slice(0, 19),
    info:  (msg) => console.log(`[${log.timestamp()}] [INFO]  ${msg}`),
    warn:  (msg) => console.warn(`[${log.timestamp()}] [WARN]  ${msg}`),
    error: (msg) => console.error(`[${log.timestamp()}] [ERROR] ${msg}`),
};

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildMessageReactions,
        // Keeps each server's emoji list up to date, for the leaderboard's allServerEmojis option
        GatewayIntentBits.GuildExpressions,
        // Server Members, when the leaderboard has repost bots configured
        ...setupLeaderboard.extraIntents()
    ],
    // Reactions on messages sent before the bot started arrive as partials
    partials: [Partials.Message, Partials.Reaction, Partials.User]
});

setupLeaderboard(client, log, [...setupRed(client, log), ...setupLeague(client, log)]);

const pending = new Map();
const processed = new Set();

client.on(Events.ClientReady, () => {
    log.info('Online');

    // Log what the bot is allowed to do
    for (const guild of client.guilds.cache.values()) {
        const perms = guild.members.me.permissions;
        log.info(`Permissions in ${guild.name}: ${perms.has('Administrator') ? 'Administrator (all)' : perms.toArray().join(', ')}`);

        const unreadable = guild.channels.cache
            .filter(c => [ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(c.type)
                && !c.permissionsFor(guild.members.me).has(['ViewChannel', 'ReadMessageHistory']))
            .map(c => '#' + c.name);
        if (unreadable.length) {
            log.info(`Channels the bot can't read history in: ${unreadable.join(', ')}`);
        }
    }
});

client.on(Events.MessageCreate, async (message) => {
    const content = message.content.trimStart();
    const isCommand = ['.np', '.fm'].some(cmd => content === cmd || content.startsWith(cmd + ' '));

    if (!message.author.bot && isCommand) {
        const timeout = setTimeout(() => pending.delete(message.channelId), 10_000);
        pending.set(message.channelId, { timeout, user: message.author.username });
        return;
    }

    if (message.author.bot && pending.has(message.channelId)) {
        if (processed.has(message.id)) return;
        processed.add(message.id);
        setTimeout(() => processed.delete(message.id), 60_000);

        const { timeout } = pending.get(message.channelId);
        clearTimeout(timeout);
        pending.delete(message.channelId);

        const raw = message.toJSON();

        let song, artist, album;

        const container = raw.components?.[0];

        if (container?.type === 17) {
            const first = container?.components?.[0];
            const mainText = first?.type === 9
                ? first?.components?.[0]?.content ?? ''
                : first?.content ?? '';

            const lines = mainText.split('\n');

            // "Embed tiny" starts with **[Song], regular embed starts with -# Now playing
            const isTiny = lines[0].startsWith('**[');
            const songLine   = isTiny ? lines[0] : lines[1];
            const artistLine = isTiny ? lines[1] : lines[2];

            if (!songLine || !artistLine) {
                log.warn('Unexpected fmbot format: ' + JSON.stringify(raw.components, null, 2));
                return;
            }

            song = songLine.slice(songLine.indexOf('[') + 1, songLine.indexOf(']'));
            const [artistPart, albumPart] = artistLine.split(' • ');
            artist = artistPart.replaceAll('**', '');
            album  = albumPart?.replaceAll('*', '').replace('\\:', ':');
        } else {
            const lines = message.content.split('\n');

            if (lines[0].startsWith('**') && lines[1]?.startsWith('By ')) {
                // "Text" format: **Song**\nBy Artist | Album\n...
                song   = lines[0].replaceAll('**', '');
                artist = lines[1].slice(3, lines[1].indexOf(' |')).replaceAll('**', '');
                album  = lines[1].slice(lines[1].indexOf(' | ') + 3).replaceAll('*', '');
            } else {
                // "Text one-line" format: **User** is listening to **Song** by **Artist**
                const afterListening = message.content.split(' is listening to ')[1];
                if (!afterListening) {
                    log.warn('Unexpected fmbot text format: ' + message.content);
                    return;
                }
                const [songPart, artistPart] = afterListening.split(' by ');
                song   = songPart.replaceAll('**', '');
                artist = artistPart.replaceAll('**', '');
            }
        }

        try {
            const token = await getSpotifyToken();
            let trackUri = await searchTrack(token, song, artist, album);

            if (!trackUri) {
                await new Promise(resolve => setTimeout(resolve, 10_000));
                trackUri = await searchTrack(token, song, artist, album);
            }

            if (trackUri) {
                if (await isTrackInPlaylist(token, trackUri)) {
                    log.info(`Already in playlist: ${song} by ${artist}`);
                    await new Promise(resolve => setTimeout(resolve, 1000));
                    await message.react(DUPLICATE_REACT);
                } else {
                    await addToPlaylist(token, trackUri);
                    log.info(`Added: ${song} by ${artist}`);
                    await new Promise(resolve => setTimeout(resolve, 1000));
                    await message.react(ADDED_REACT);
                }
            } else {
                log.warn(`Not found on Spotify: ${song} by ${artist}`);
            }
        } catch (err) {
            log.error(`Spotify error for "${song}" by ${artist}: ${err.message}`);
        }
    }
});

async function getSpotifyToken() {
    const credentials = Buffer.from(
        `${process.env.SPOTIFY_CLIENT_ID}:${process.env.SPOTIFY_CLIENT_SECRET}`
    ).toString('base64');

    const response = await fetch('https://accounts.spotify.com/api/token', {
        method: 'POST',
        headers: {
            'Authorization': `Basic ${credentials}`,
            'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: process.env.SPOTIFY_REFRESH_TOKEN
        })
    });

    const data = await response.json();

    if (!response.ok) {
        log.error(`Spotify token request failed (${response.status}): ${JSON.stringify(data)}`);
    }

    return data.access_token;
}

async function searchTrack(token, song, artist, album) {
    const filtered = album
        ? `track:"${song}" artist:"${artist}" album:"${album}"`
        : `track:"${song}" artist:"${artist}"`;
    const fallback = `${song} ${artist}`;

    const uri = (await runSearch(token, filtered)) ?? (await runSearch(token, fallback));

    if (!uri) {
        log.warn(`No Spotify match for queries: "${filtered}" / "${fallback}"`);
    }

    return uri;
}

async function runSearch(token, query) {
    const response = await fetch(
        `https://api.spotify.com/v1/search?q=${encodeURIComponent(query)}&type=track&limit=1`,
        { headers: { 'Authorization': `Bearer ${token}` } }
    );

    const data = await response.json();

    if (!response.ok) {
        log.error(`Spotify search request failed (${response.status}) for "${query}": ${JSON.stringify(data)}`);
        return undefined;
    }

    return data.tracks?.items?.[0]?.uri;
}

async function isTrackInPlaylist(token, trackUri) {
    let url = `https://api.spotify.com/v1/playlists/${process.env.SPOTIFY_PLAYLIST_ID}/tracks?limit=100`;

    while (url) {
        const response = await fetch(url, {
            headers: { 'Authorization': `Bearer ${token}` }
        });
        const data = await response.json();

        if (!data.items) {
            log.error('Unexpected playlist response: ' + JSON.stringify(data));
            return false;
        }

        if (data.items.some(item => item.track?.uri === trackUri)) return true;

        url = data.next;
    }

    return false;
}

async function addToPlaylist(token, trackUri) {
    await fetch(`https://api.spotify.com/v1/playlists/${process.env.SPOTIFY_PLAYLIST_ID}/tracks`, {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({ uris: [trackUri] })
    });
}

client.login(process.env.DISCORD_TOKEN).catch((err) => {
    log.error(`Login failed: ${err.message}`);
    if (/disallowed intents/i.test(err.message)) {
        log.error('repostBots in leaderboard-config.json needs the Server Members Intent. Turn it on in the '
            + 'Discord Developer Portal (your app > Bot > Privileged Gateway Intents), or remove repostBots.');
    }
    process.exit(1);
});
