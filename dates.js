// Calendar days in a timezone, shared by /featured and the recommendation league.
// A day is { year, month, day }; a null timezone means the bot machine's own.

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

function parseTimezone(timezone) {
    if (!timezone) return null;
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    } catch {
        throw new Error(`timezone "${timezone}" isn't a timezone name like "America/Toronto"`);
    }
    return timezone;
}

module.exports = { zonedParts, startOfDay, dateBefore, parseDay, nextDay, dayKey, dayLabel, parseTimezone };
