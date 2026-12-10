// Spotify Web API lookups for the recommendation league: searching for a track and fetching one by ID.
// Uses the same Spotify app and refresh token as the playlist feature in app.js.

const TIMEOUT_MS = 5_000;
// Search results per request. Spotify allows at most 10 for apps in development mode.
const SEARCH_LIMIT = 10;

// Access tokens last an hour; one is kept until a minute before it expires, so autocomplete (a request on
// every keystroke) doesn't ask for a new token each time
let token = null;
let tokenExpires = 0;
let pendingToken = null;

async function getToken() {
    if (token && Date.now() < tokenExpires - 60_000) return token;
    pendingToken ??= (async () => {
        const credentials = Buffer.from(`${process.env.SPOTIFY_CLIENT_ID}:${process.env.SPOTIFY_CLIENT_SECRET}`).toString('base64');
        const res = await fetch('https://accounts.spotify.com/api/token', {
            method: 'POST',
            headers: { Authorization: `Basic ${credentials}`, 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: process.env.SPOTIFY_REFRESH_TOKEN ?? '' }),
            signal: AbortSignal.timeout(TIMEOUT_MS)
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.access_token) {
            throw new Error(`Spotify token request failed (${res.status}): ${data.error_description ?? data.error ?? 'no token'}`);
        }
        token = data.access_token;
        tokenExpires = Date.now() + (data.expires_in ?? 3600) * 1000;
        return token;
    })().finally(() => { pendingToken = null; });
    return pendingToken;
}

async function api(path) {
    const res = await fetch(`https://api.spotify.com/v1/${path}`, {
        headers: { Authorization: `Bearer ${await getToken()}` },
        signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    if (res.status === 404) return null;
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`Spotify request failed (${res.status}): ${data?.error?.message ?? 'no details'}`);
    return data;
}

// Only what the league shows and stores
function simplify(track) {
    return {
        id: track.id,
        title: track.name,
        artists: (track.artists ?? []).map(a => a.name).join(', '),
        album: track.album?.name ?? '',
        year: track.album?.release_date?.slice(0, 4) ?? '',
        // The largest cover, usually 640px
        image: [...(track.album?.images ?? [])].sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0]?.url ?? null,
        url: track.external_urls?.spotify ?? `https://open.spotify.com/track/${track.id}`
    };
}

// A track ID from a Spotify link (open.spotify.com/track/..., spotify:track:...) or a bare ID, otherwise null
function trackIdFrom(text) {
    const value = String(text).trim();
    const match = value.match(/(?:open\.spotify\.com\/(?:intl-[a-z-]+\/)?track\/|spotify:track:)([A-Za-z0-9]{22})/)
        ?? value.match(/^([A-Za-z0-9]{22})$/);
    return match?.[1] ?? null;
}

async function searchTracks(query, limit = SEARCH_LIMIT) {
    const data = await api(`search?type=track&limit=${Math.min(limit, SEARCH_LIMIT)}&q=${encodeURIComponent(query)}`);
    return (data?.tracks?.items ?? []).filter(Boolean).map(simplify);
}

async function getTrack(id) {
    const track = await api(`tracks/${encodeURIComponent(id)}`);
    return track ? simplify(track) : null;
}

module.exports = { searchTracks, getTrack, trackIdFrom };
