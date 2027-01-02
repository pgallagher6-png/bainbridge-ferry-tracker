// Bainbridge Ferry Tracker
//
// Two sources:
//   - the printed schedule, through the Cloudflare Worker (as before)
//   - live boat positions and drive-up car space, through /api/live on this site
// If the live source is unreachable the page still shows the schedule.

const API_URL = 'https://bainbridge-ferry-api.pgallagher6.workers.dev';
const LIVE_URL = '/api/live';

const MIN = 60000;
const PACIFIC = 'America/Los_Angeles';
const CROSSING_MIN = 35;          // dock to dock
const LEAD_WITH_USUAL_MIN = 180;  // a starred sailing leads the screen when it is this close
const PIN_STORE = 'ferryUsualSailings';
const MEMORY_STORE = 'ferryLiveMemory';

const DIRS = {
    'bainbridge-seattle': { key: 'toSeattle', from: 3, to: 7, fromName: 'Bainbridge', toName: 'Seattle' },
    'seattle-bainbridge': { key: 'toBainbridge', from: 7, to: 3, fromName: 'Seattle', toName: 'Bainbridge' }
};

let currentDirection = 'bainbridge-seattle';
let schedule = null;        // { toSeattle: [sailing], toBainbridge: [sailing] }
let scheduleMode = false;   // true when the built-in backup timetable is in use
let nextDayAdded = false;
let live = null;            // last good answer from /api/live
let hero = null;            // what the big card is showing, for the ticking countdown
let showAll = false;
let cameraVisible = false;

// ---------- time helpers (always Pacific, whatever the phone is set to) ----------

function pacificParts(ms) {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: PACIFIC, hourCycle: 'h23',
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', weekday: 'short'
    }).formatToParts(new Date(ms));
    const get = type => parts.find(p => p.type === type).value;
    return {
        year: Number(get('year')), month: Number(get('month')), day: Number(get('day')),
        hour: Number(get('hour')), minute: Number(get('minute')), weekday: get('weekday')
    };
}

function fmtTime(ms) {
    return new Date(ms).toLocaleTimeString('en-US', {
        hour: 'numeric', minute: '2-digit', hour12: true, timeZone: PACIFIC
    });
}

// The ferry "day" runs from the first morning boat to the last boat after midnight.
function serviceDate(now, addDays) {
    const p = pacificParts(now);
    const d = new Date(Date.UTC(p.year, p.month - 1, p.day));
    if (p.hour < 3) d.setUTCDate(d.getUTCDate() - 1);
    d.setUTCDate(d.getUTCDate() + (addDays || 0));
    return d.toISOString().slice(0, 10);
}

function pacificWallToMs(year, month, day, hour, minute) {
    for (const offset of [8, 7]) {
        const guess = Date.UTC(year, month - 1, day, hour + offset, minute);
        if (pacificParts(guess).hour === hour % 24) return guess;
    }
    return Date.UTC(year, month - 1, day, hour + 8, minute);
}

function pinKey(sailing) {
    const p = pacificParts(sailing.depart);
    return String(p.hour).padStart(2, '0') + ':' + String(p.minute).padStart(2, '0');
}

// A late boat needs a little longer at the dock by day than late at night.
function turnMinutes(now) {
    const h = pacificParts(now).hour;
    return (h >= 21 || h < 5) ? 11 : 16;
}

// ---------- usual sailings (kept on this phone) ----------

function readPins() {
    try {
        const saved = JSON.parse(localStorage.getItem(PIN_STORE) || '{}');
        return (saved && typeof saved === 'object') ? saved : {};
    } catch (e) {
        return {};
    }
}

function isPinned(sailing, dirName) {
    const list = readPins()[dirName];
    return Array.isArray(list) && list.includes(pinKey(sailing));
}

function togglePin(key, dirName) {
    const pins = readPins();
    const list = Array.isArray(pins[dirName]) ? pins[dirName] : [];
    pins[dirName] = list.includes(key) ? list.filter(k => k !== key) : list.concat(key);
    try {
        localStorage.setItem(PIN_STORE, JSON.stringify(pins));
    } catch (e) {
        // private browsing: the star simply will not stick
    }
    render();
}

// ---------- what WSF stops telling us (kept on this phone) ----------
//
// WSF drops a sailing's car count once its printed time passes, even while the boat is still
// loading, and never says when a boat tied up. The server remembers both when it can; this is
// the phone's own copy, so a boat held at the dock keeps its count and gets a leaving estimate.

// Adds back the last count seen for sailings whose printed time has passed, marked with `asOf`.
function withRemembered(memory, terminal, rows, now) {
  if (!Array.isArray(rows)) return rows;
  const have = new Set();
  for (const row of rows) {
    if (row.depart == null) continue;
    have.add(row.depart);
    if (row.asOf == null && (row.driveUp != null || row.cancelled)) {
      memory[`${terminal}:${row.depart}`] = { row, seenAt: now };
    }
  }
  const out = rows.slice();
  for (const key of Object.keys(memory)) {
    const entry = memory[key];
    if (now - entry.row.depart > 180 * MIN) { delete memory[key]; continue; }
    if (!key.startsWith(`${terminal}:`) || have.has(entry.row.depart)) continue;
    if (entry.row.depart > now + MIN) continue; // not yet due: WSF left it out for some other reason
    if (entry.seenAt < entry.row.depart - 10 * MIN) continue; // last seen long before it sailed: too old to show
    out.push({ ...entry.row, asOf: entry.seenAt });
  }
  return out.sort((a, b) => (a.depart || 0) - (b.depart || 0));
}

// Sets v.arrivedAt when we watched this boat come in to the dock it is sitting at.
function noteArrival(memory, v, now) {
  const before = memory[v.id];
  if (!v.atDock) {
    memory[v.id] = { atDock: false, to: v.to, eta: v.eta, seenAt: now };
    return;
  }
  // The same stop only if nothing says the boat has been away and come back since we last looked:
  // WSF still names the same departure for it, or, when it names none, it was seen here too
  // recently to have crossed over and returned.
  const sched = v.scheduledDeparture != null ? v.scheduledDeparture : null;
  const sameStop = before && before.atDock && before.at === v.from &&
    (sched != null && before.sched != null ? sched === before.sched : now - before.seenAt <= 60 * MIN);
  if (sameStop) {
    if (v.arrivedAt == null) v.arrivedAt = before.arrivedAt;
    else before.arrivedAt = v.arrivedAt;
    before.seenAt = now;
    if (sched != null) before.sched = sched;
    return;
  }
  let arrivedAt = v.arrivedAt != null ? v.arrivedAt : null;
  if (arrivedAt == null && before && !before.atDock && before.to === v.from) {
    if (now - before.seenAt <= 2 * MIN) {
      arrivedAt = Math.round((before.seenAt + now) / 2);           // saw it tie up, near enough
    } else if (before.eta && before.eta >= before.seenAt - 2 * MIN && before.eta <= now && now - before.eta <= 45 * MIN) {
      arrivedAt = before.eta;                                       // nobody was watching: WSF's own estimate
    }
  }
  memory[v.id] = { atDock: true, at: v.from, arrivedAt, sched, seenAt: now };
  v.arrivedAt = arrivedAt;
}

function applyMemory(fresh) {
    let memory = { boats: {}, space: {} };
    try {
        const saved = JSON.parse(localStorage.getItem(MEMORY_STORE) || '{}');
        if (saved && typeof saved === 'object') memory = { boats: saved.boats || {}, space: saved.space || {} };
    } catch (e) {
        // nothing saved, or private browsing
    }
    const now = fresh.fetchedAt;
    for (const v of (Array.isArray(fresh.vessels) ? fresh.vessels : [])) noteArrival(memory.boats, v, now);
    for (const terminal of Object.keys(fresh.space || {})) {
        fresh.space[terminal] = withRemembered(memory.space, terminal, fresh.space[terminal], now);
    }
    try {
        localStorage.setItem(MEMORY_STORE, JSON.stringify(memory));
    } catch (e) {
        // private browsing: it simply will not last past this page
    }
}

// ---------- a second opinion on WSF's arrival time ----------
//
// WSF's own estimate of when a boat lands is usually good, but now and then it is wildly off
// (January 1, 2027: the Tacoma, on time and making 17 knots, was given an arrival 87 minutes
// after it left). An estimate that far from a normal crossing is checked against where the boat
// is and how fast it is going, and WSF's figure is kept only if the two agree.

const DOCKS = { 3: { lat: 47.6223, lon: -122.5096 }, 7: { lat: 47.6026, lon: -122.3393 } };
const ETA_TRUST_MIN = 12;   // how far an estimate may sit from a normal crossing before it is checked
const CRUISE_KNOTS = 17;

// Sea miles still to go, a little more than the straight line because the route bends.
function milesToGo(v) {
    const dock = DOCKS[v.to];
    if (!dock || typeof v.lat !== 'number' || typeof v.lon !== 'number' || !v.lat || !v.lon) return null;
    const north = (dock.lat - v.lat) * 60;
    const east = (dock.lon - v.lon) * 60 * Math.cos(v.lat * Math.PI / 180);
    return Math.hypot(north, east) * 1.1;
}

// When the boat should land, going by its position and speed alone.
function positionEta(v, now) {
    const miles = milesToGo(v);
    if (miles == null) return null;
    // Pulling away from a dock a boat is slow for a few minutes; judge it at cruising speed.
    const knots = typeof v.speed === 'number' && v.speed >= 10 ? v.speed : CRUISE_KNOTS;
    return (v.timeStamp || now) + (miles / knots) * 60 * MIN;
}

// The arrival time the page should use for a boat under way.
function believableEta(v, now) {
    if (v.atDock || !v.leftDock) return v.eta || null;
    const usual = v.leftDock + CROSSING_MIN * MIN;
    if (v.eta && Math.abs(v.eta - usual) <= ETA_TRUST_MIN * MIN) return v.eta;
    const own = positionEta(v, now);
    if (own == null) return v.eta ? Math.max(usual, now) : null; // no position: a normal crossing, not yet landed
    if (v.eta && Math.abs(v.eta - own) <= ETA_TRUST_MIN * MIN) return v.eta; // the boat really is that slow
    return own;
}

// ---------- loading ----------

async function init() {
    await loadFerryData();
    setInterval(updateCountdown, 1000);
    setInterval(loadFerryData, 30000);
}

async function fetchJson(url) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(url + ' answered ' + response.status);
    return response.json();
}

function readSchedule(data) {
    if (!data || !data.schedules) return null;
    const clean = list => (list || [])
        .map(s => ({ depart: Date.parse(s.depart), vesselId: s.vesselId, vesselName: s.vesselName }))
        .filter(s => !isNaN(s.depart))
        .sort((a, b) => a.depart - b.depart);
    return { toSeattle: clean(data.schedules.toSeattle), toBainbridge: clean(data.schedules.toBainbridge) };
}

function mergeSchedule(base, extra) {
    for (const key of ['toSeattle', 'toBainbridge']) {
        const seen = new Set(base[key].map(s => s.depart));
        base[key] = base[key].concat(extra[key].filter(s => !seen.has(s.depart)))
            .sort((a, b) => a.depart - b.depart);
    }
}

async function loadFerryData() {
    const now = Date.now();
    const [scheduleRes, liveRes] = await Promise.allSettled([
        fetchJson(`${API_URL}/schedule/${serviceDate(now, 0)}`),
        fetchJson(LIVE_URL)
    ]);

    const fresh = scheduleRes.status === 'fulfilled' ? readSchedule(scheduleRes.value) : null;
    if (fresh && (fresh.toSeattle.length || fresh.toBainbridge.length)) {
        schedule = fresh;
        scheduleMode = false;
        nextDayAdded = false;
        document.getElementById('alertBanner').classList.remove('active', 'error'); // connection is back
    } else if (!schedule) {
        schedule = backupSchedule(now);
        scheduleMode = true;
        showError('Unable to load the live schedule. Showing the backup timetable, which may be out of date.');
    }

    if (liveRes.status === 'fulfilled' && liveRes.value && liveRes.value.fetchedAt) {
        const fresh = liveRes.value;
        // WSF sometimes drops one of its feeds for a moment (seen as a boat pulls away).
        // Keep the last good copy of that piece for up to three minutes instead of blanking it.
        if (live && fresh.fetchedAt - live.fetchedAt < 3 * MIN) {
            if (!Array.isArray(fresh.vessels) && Array.isArray(live.vessels)) fresh.vessels = live.vessels;
            if (!Array.isArray(fresh.alerts) && Array.isArray(live.alerts)) fresh.alerts = live.alerts;
            fresh.space = fresh.space || {};
            for (const key of Object.keys(live.space || {})) {
                if (!Array.isArray(fresh.space[key]) && Array.isArray(live.space[key])) fresh.space[key] = live.space[key];
            }
        }
        // Before anything reads it: swap out an arrival time from WSF that the boat's own position contradicts.
        for (const v of (Array.isArray(fresh.vessels) ? fresh.vessels : [])) {
            if (v.wsfEta === undefined) { v.wsfEta = v.eta; v.eta = believableEta(v, fresh.fetchedAt); }
        }
        applyMemory(fresh);
        live = fresh;
    } else if (live && now - live.fetchedAt > 3 * MIN) {
        live = null; // too old to trust
    }

    // Late at night, once today's boats are gone, bring in tomorrow morning's.
    if (!scheduleMode && !nextDayAdded && pendingSailings(currentDirection, Date.now()).length < 3) {
        nextDayAdded = true;
        try {
            const tomorrow = readSchedule(await fetchJson(`${API_URL}/schedule/${serviceDate(now, 1)}`));
            if (tomorrow) mergeSchedule(schedule, tomorrow);
        } catch (e) {
            console.warn('Could not load the next day schedule', e);
        }
    }

    document.getElementById('lastUpdated').textContent = fmtTime(Date.now());
    document.getElementById('loadingState').style.display = 'none';
    document.getElementById('ferryContent').style.display = 'block';
    document.getElementById('heroBlock').style.display = 'block';
    render();
}

// Backup timetable, used only when the schedule cannot be reached.
function backupSchedule(now) {
    const times = {
        toSeattle: [
            '5:30 AM', '6:20 AM', '7:10 AM', '8:00 AM', '8:50 AM',
            '9:40 AM', '10:30 AM', '11:20 AM', '12:10 PM', '1:00 PM',
            '1:50 PM', '2:40 PM', '3:30 PM', '4:20 PM', '5:10 PM',
            '6:00 PM', '6:50 PM', '7:40 PM', '8:30 PM', '9:20 PM',
            '10:10 PM', '11:00 PM', '11:50 PM'
        ],
        toBainbridge: [
            '6:10 AM', '7:00 AM', '7:50 AM', '8:40 AM', '9:30 AM',
            '10:20 AM', '11:10 AM', '12:00 PM', '12:50 PM', '1:40 PM',
            '2:30 PM', '3:20 PM', '4:10 PM', '5:00 PM', '5:50 PM',
            '6:40 PM', '7:30 PM', '8:20 PM', '9:10 PM', '10:00 PM',
            '10:50 PM', '11:40 PM'
        ]
    };
    const p = pacificParts(now);
    const build = list => list.map(text => {
        const [clock, period] = text.split(' ');
        const [h, m] = clock.split(':').map(Number);
        let hour = h % 12;
        if (period === 'PM') hour += 12;
        return { depart: pacificWallToMs(p.year, p.month, p.day, hour, m), vesselId: null, vesselName: null };
    });
    return { toSeattle: build(times.toSeattle), toBainbridge: build(times.toBainbridge) };
}

// ---------- working out where each sailing stands ----------

function liveVessels() {
    if (!live || !Array.isArray(live.vessels)) return [];
    return live.vessels.filter(v => v.inService);
}

function vesselFor(sailing) {
    if (sailing.vesselId == null) return null;
    return liveVessels().find(v => v.id === sailing.vesselId) || null;
}

// For one boat: which sailing in this direction is its next one, and when should it really leave?
// The printed schedule itself shows how quickly this boat can turn around at that hour, so a
// boat that is on time is never called late just because the night schedule is tight.
function vesselPlan(v, dirName, now) {
    const d = DIRS[dirName];
    const otherKey = dirName === 'bainbridge-seattle' ? 'toBainbridge' : 'toSeattle';
    const list = (schedule[d.key] || []).filter(s => s.vesselId === v.id);
    const sched = v.scheduledDeparture;
    const turn = turnMinutes(now) * MIN;
    const cross = CROSSING_MIN * MIN;
    const eta = v.eta || (v.leftDock ? v.leftDock + cross : null);
    // Time at the dock after a crossing that was scheduled to start at `from` and sail again at `next`.
    const dockTime = (from, next) => from != null ? Math.min(turn, Math.max(next - from - cross, 5 * MIN)) : turn;
    // Far dock to leaving our dock: crossing plus time at our dock.
    const comeBack = (from, next) => cross + dockTime(from, next);
    let phase = 'unknown', target = null, expected = null;
    let floor = false; // true when `expected` is only the soonest possible: it slides while the boat sits
    let ready = null;  // at our dock, running late: when it should be loaded and gone, from when it tied up

    if (v.atDock && v.from === d.from) {
        // Sitting at our dock.
        phase = 'atOurDock';
        target = sched != null ? list.find(s => s.depart >= sched - 3 * MIN)
                               : list.find(s => s.depart >= now - 20 * MIN);
        if (target) {
            // A boat that tied up too late to make its time needs a normal stop to unload and load.
            // One that came in with time to spare was ready at its printed time.
            if (v.arrivedAt != null) {
                ready = v.arrivedAt > target.depart - 8 * MIN ? v.arrivedAt + turn : target.depart;
            }
            expected = Math.max(target.depart, now, ready || 0);
        }
    } else if (!v.atDock && v.to === d.from) {
        // On its way over to us.
        phase = 'inbound';
        const after = sched != null ? sched : (v.leftDock || now) - 5 * MIN;
        target = list.find(s => s.depart > after);
        if (target) expected = eta ? Math.max(target.depart, eta + dockTime(sched, target.depart)) : target.depart;
    } else if (v.atDock && v.from === d.to) {
        // Still at the far dock.
        phase = 'atFarDock';
        const after = sched != null ? sched : now - 5 * MIN;
        target = list.find(s => s.depart > after);
        if (target) {
            const soonest = Math.max(sched || now, now) + comeBack(sched, target.depart);
            expected = Math.max(target.depart, soonest);
            // Past its own departure time and still tied up: every minute it sits pushes this back.
            floor = soonest > target.depart && (sched == null || now > sched + 2 * MIN);
        }
    } else if (!v.atDock && v.from === d.from) {
        // Just left us; it has to go over and come back.
        phase = 'outbound';
        const left = sched != null ? sched : (v.leftDock || now);
        target = list.find(s => s.depart > left + 3 * MIN);
        if (target && eta) {
            const far = (schedule[otherKey] || []).find(s => s.vesselId === v.id && s.depart > left);
            if (far && far.depart < target.depart) {
                const leaveFar = Math.max(far.depart, eta + dockTime(sched, far.depart));
                expected = Math.max(target.depart, leaveFar + comeBack(far.depart, target.depart));
            } else {
                expected = Math.max(target.depart, eta + turn + cross + turn);
            }
        } else if (target) {
            expected = target.depart;
        }
    }
    return { phase, target, expected, eta, floor, ready };
}

function sailingState(sailing, dirName, now, plans) {
    const v = vesselFor(sailing);
    const state = { sailing, vessel: v, plan: null, live: false, expected: null, floor: false, lateMin: 0, departed: sailing.depart < now };
    if (!v) return state;

    if (!plans.has(v.id)) plans.set(v.id, vesselPlan(v, dirName, now));
    const plan = plans.get(v.id);
    state.plan = plan;
    if (!plan.target) return state;

    if (sailing === plan.target) {
        // This is the boat's very next trip from our dock, so the live data speaks to it.
        state.live = true;
        state.departed = false;
        state.expected = plan.expected;
        state.floor = plan.floor;
        state.lateMin = Math.max(0, Math.round((plan.expected - sailing.depart) / MIN));
    } else if (sailing.depart < plan.target.depart) {
        // The boat has already moved on to a later trip.
        state.departed = sailing.depart <= now + 5 * MIN;
    } else {
        state.departed = false; // a later trip: nothing live to say yet
    }
    // Never hang on to a sailing for hours on the strength of stale data.
    if (!state.departed && sailing.depart < now - 3 * 60 * MIN) state.departed = true;
    return state;
}

// When a sailing is really expected to go: the live estimate if there is one, else the printed time.
function effectiveDepart(state) {
    return state.live && state.expected != null ? state.expected : state.sailing.depart;
}

function pendingSailings(dirName, now) {
    if (!schedule) return [];
    const plans = new Map();
    return (schedule[DIRS[dirName].key] || [])
        .map(s => sailingState(s, dirName, now, plans))
        .filter(st => !st.departed);
}

function spaceFor(sailing, dirName) {
    const rows = live && live.space && live.space[DIRS[dirName].from];
    if (!Array.isArray(rows)) return null;
    return rows.find(r => r.depart != null && Math.abs(r.depart - sailing.depart) <= 2 * MIN) || null;
}

function spaceText(space) {
    if (!space) return null;
    if (space.cancelled) return { text: 'Cancelled', cls: 'alert', sub: '', asOf: '' };
    if (space.driveUp == null) return null;
    const share = space.max ? space.driveUp / space.max : 1;
    const cls = space.driveUp <= 0 ? 'alert' : share < 0.1 ? 'alert' : share < 0.35 ? 'warning' : 'good';
    // WSF has stopped posting this sailing's count: say when the number is from.
    const asOf = space.asOf != null ? ` at ${fmtTime(space.asOf)}` : '';
    if (space.driveUp <= 0) return { text: 'Full', cls, asOf, sub: (space.max ? `0 of ${space.max} spaces` : '') + asOf };
    return { text: String(space.driveUp), cls, asOf, sub: (space.max ? `of ${space.max} open` : 'open') + asOf };
}

function statusLine(state, space, dirName) {
    if (space && space.cancelled) return { text: 'This sailing is cancelled', cls: 'alert', alone: true };
    if (scheduleMode) return { text: '', cls: '' };
    if (!state.vessel) return { text: 'no live read', cls: '' };
    if (!state.live) return { text: 'scheduled', cls: '' };
    if (state.lateMin >= 2) {
        // At our dock with no record of when it tied up: all we can say is how far past its time it is.
        if (state.plan.phase === 'atOurDock' && state.plan.ready == null) return { text: `${state.lateMin} min behind`, cls: 'warning' };
        // The big time already shows when to expect it; this line says what it was meant to be and why.
        if (state.floor) return { text: `boat still at ${DIRS[dirName].toName}`, cls: 'warning' };
        return { text: `${state.lateMin} min late`, cls: 'warning' };
    }
    return { text: 'on time', cls: 'good' };
}

function boatLine(state, dirName, now) {
    const d = DIRS[dirName];
    const v = state.vessel;
    if (!v || !state.plan) {
        if (scheduleMode) return 'Not available with the backup timetable.';
        const name = state.sailing.vesselName ? `M/V ${state.sailing.vesselName}` : 'this boat';
        return `No live position for ${name} right now.`;
    }
    const name = `M/V ${v.name}`;
    const sched = v.scheduledDeparture;
    const eta = state.plan.eta;
    const about = v.eta ? '' : 'about ';
    switch (state.plan.phase) {
        case 'atOurDock':
            return `${name} is at the ${d.fromName} dock.`;
        case 'inbound': {
            let text = `${name} is crossing from ${d.toName}`;
            if (eta) text += `, due at ${d.fromName} ${about}${fmtTime(eta)}`;
            text += '.';
            if (v.leftDock && sched) {
                const late = Math.round((v.leftDock - sched) / MIN);
                text += late >= 2 ? ` It left ${d.toName} ${late} min late.` : ` It left ${d.toName} on time.`;
            }
            return text;
        }
        case 'atFarDock': {
            let text = `${name} is at the ${d.toName} dock`;
            if (sched && now > sched + 2 * MIN) {
                text += `, ${Math.round((now - sched) / MIN)} min past its ${fmtTime(sched)} departure`;
            } else if (sched) {
                text += `, due to leave there at ${fmtTime(sched)}`;
            }
            return text + '.';
        }
        case 'outbound': {
            let text = `${name} is crossing to ${d.toName}`;
            if (eta) text += `, due there ${about}${fmtTime(eta)}`;
            return text + ', then comes back.';
        }
        default:
            return `${name} is in service, position unclear.`;
    }
}

// One plain line for any boat on the route, whichever sailing the screen is leading with.
function vesselLine(v, now) {
    const place = id => (id === 3 ? 'Bainbridge' : id === 7 ? 'Seattle' : null);
    const name = `M/V ${v.name}`;
    const from = place(v.from), to = place(v.to);
    const sched = v.scheduledDeparture;
    if (v.atDock && from) {
        let text = `${name} is at the ${from} dock`;
        if (sched && now > sched + 2 * MIN) {
            text += `, ${Math.round((now - sched) / MIN)} min past its ${fmtTime(sched)} departure`;
        } else if (sched) {
            text += `, due to leave at ${fmtTime(sched)}`;
        }
        return text + '.';
    }
    if (!v.atDock && to) {
        const eta = v.eta || (v.leftDock ? v.leftDock + CROSSING_MIN * MIN : null);
        let text = `${name} is crossing to ${to}`;
        if (eta) text += `, due ${v.eta ? '' : 'about '}${fmtTime(eta)}`;
        text += '.';
        if (v.leftDock && sched && from) {
            const late = Math.round((v.leftDock - sched) / MIN);
            text += late >= 2 ? ` It left ${from} ${late} min late.` : ` It left ${from} on time.`;
        }
        return text;
    }
    return `${name} is in service, position unclear.`;
}

// ---------- the little map ----------

// Bainbridge is the west end (0), Seattle the east end (1).
const WEST_LON = -122.5097;  // Bainbridge terminal
const EAST_LON = -122.3393;  // Seattle, Colman Dock

function crossingFraction(v, now) {
    if (typeof v.lon === 'number' && v.lon !== 0) {
        return Math.min(1, Math.max(0, (v.lon - WEST_LON) / (EAST_LON - WEST_LON)));
    }
    // No position from WSF: place the boat from its dock, or from how long it has been under way.
    const atEnd = terminal => (terminal === 7 ? 1 : 0);
    if (v.atDock || !v.leftDock) return atEnd(v.from);
    const arrive = v.eta || v.leftDock + CROSSING_MIN * MIN;
    const done = Math.min(1, Math.max(0, (now - v.leftDock) / (arrive - v.leftDock)));
    const start = atEnd(v.from), end = atEnd(v.to);
    return start + (end - start) * done;
}

function mapLeft(fraction) {
    // The dashed line runs from 58px in from the left to 50px in from the right.
    return `calc(58px + (100% - 108px) * ${fraction.toFixed(4)})`;
}

function placeMarker(boatId, arrowId, nameId, v, fraction, nameFraction) {
    document.getElementById(boatId).style.left = mapLeft(fraction);
    // An arrow in the marker shows which way the boat is heading; none while it sits at a dock.
    const arrow = document.getElementById(arrowId);
    arrow.style.display = v.atDock ? 'none' : 'block';
    arrow.style.transform = v.to === 3 ? 'rotate(180deg)' : 'none';
    const name = document.getElementById(nameId);
    name.textContent = v.name;
    name.style.left = mapLeft(nameFraction);
}

// Both boats are always drawn. The one the big card is about gets the larger marker.
function drawMap(state, now) {
    const map = document.getElementById('routeMap');
    const boats = liveVessels();
    const lead = (state && state.vessel) || boats[0];
    if (!lead) {
        map.classList.remove('active');
        return;
    }
    const fraction = crossingFraction(lead, now);
    // Keep the name clear of the edges.
    placeMarker('mapBoat', 'mapArrow', 'mapBoatName', lead, fraction, Math.min(0.86, Math.max(0.14, fraction)));

    const otherEl = document.getElementById('mapOther');
    const otherName = document.getElementById('mapOtherName');
    const other = boats.find(v => v.id !== lead.id);
    if (other) {
        const otherFraction = crossingFraction(other, now);
        // The second boat's name sits below the line so the two names never run together.
        placeMarker('mapOther', 'mapOtherArrow', 'mapOtherName', other, otherFraction, Math.min(0.78, Math.max(0.22, otherFraction)));
        otherEl.style.display = 'flex';
        otherName.style.display = 'block';
    } else {
        otherEl.style.display = 'none';
        otherName.style.display = 'none';
    }
    const where = f => (f < 0.03 ? 'at Bainbridge' : f > 0.97 ? 'at Seattle' : 'on the crossing');
    map.setAttribute('aria-label', `Map of the crossing: ${lead.name} is ${where(fraction)}` +
        (other ? `, ${other.name} is ${where(crossingFraction(other, now))}` : ''));
    map.classList.add('active');
}

// WSF's own service alerts for this route: title on show, full text on a tap.
function renderAlerts() {
    const box = document.getElementById('wsfAlerts');
    const alerts = live && Array.isArray(live.alerts) ? live.alerts : null;
    const signature = alerts ? alerts.map(a => a.id).join(',') : (live ? 'unavailable' : 'offline');
    if (box.dataset.shown === signature) return; // unchanged: leave any opened alert open
    box.dataset.shown = signature;
    box.innerHTML = '';
    const shownCount = alerts ? Math.min(alerts.length, 5) : 0;
    setText('wsfAlertsLabel', shownCount ? `WSF alerts (${shownCount})` : 'WSF alerts');
    if (!alerts || alerts.length === 0) {
        const none = document.createElement('div');
        none.className = 'alert-none';
        none.textContent = alerts ? 'No WSF alerts for this route right now.' : 'WSF alerts are unavailable right now.';
        box.appendChild(none);
        return;
    }
    for (const alert of alerts.slice(0, 5)) {
        const item = document.createElement('details');
        item.className = 'wsf-alert';
        const title = document.createElement('summary');
        title.textContent = alert.title;
        item.appendChild(title);
        if (alert.text) {
            const text = document.createElement('p');
            text.textContent = alert.text;
            item.appendChild(text);
        }
        if (alert.published) {
            const date = document.createElement('div');
            date.className = 'alert-date';
            date.textContent = 'Posted ' + new Date(alert.published).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: PACIFIC });
            item.appendChild(date);
        }
        box.appendChild(item);
    }
}

// The whole alerts list folds under its heading. It starts folded, and the
// rider's last choice is remembered on this phone.
const ALERTS_OPEN_STORE = 'wsfAlertsOpen';
function setUpAlertsFold() {
    const section = document.getElementById('wsfAlertsSection');
    if (!section) return;
    try { section.open = localStorage.getItem(ALERTS_OPEN_STORE) === '1'; } catch (e) { /* storage off: stay folded */ }
    section.addEventListener('toggle', () => {
        try { localStorage.setItem(ALERTS_OPEN_STORE, section.open ? '1' : '0'); } catch (e) { /* not saved */ }
    });
}
setUpAlertsFold();

// ---------- drawing ----------

function setText(id, text) {
    document.getElementById(id).textContent = text;
}

function render() {
    if (!schedule) return;
    const now = Date.now();
    const dirName = currentDirection;
    const pending = pendingSailings(dirName, now);

    document.getElementById('liveLabel').textContent =
        scheduleMode ? 'BACKUP TIMETABLE' : (live ? 'LIVE DATA' : 'SCHEDULE ONLY');
    renderAlerts();

    const altRow = document.getElementById('altRow');
    altRow.classList.remove('active');

    if (pending.length === 0) {
        hero = null;
        setText('heroTitle', 'Next Departure');
        setText('nextDeparture', 'No more today');
        document.getElementById('countdown').style.display = 'block';
        setText('countdown', 'Service resumes in the morning');
        setText('boatNow', '');
        setText('boatOther', '');
        drawMap(null, now);
        const line = document.getElementById('delayLine');
        line.textContent = '';
        line.className = 'delay-line';
        line.style.display = 'none';
        document.getElementById('spacePill').style.display = 'none';
        document.getElementById('scheduleList').innerHTML = '';
        document.getElementById('showAllBtn').style.display = 'none';
        return;
    }

    // Lead with a starred sailing when one is coming up soon; otherwise the next boat.
    // A cancelled sailing never leads; it stays in the list below, marked Cancelled.
    const running = pending.filter(st => { const sp = spaceFor(st.sailing, dirName); return !(sp && sp.cancelled); });
    const pool = running.length ? running : pending;
    // Follow the boats, not the timetable slot: a sailing whose boat is stuck behind a later one
    // does not get to hold the top of the screen.
    const byReal = pool.slice().sort((a, b) => effectiveDepart(a) - effectiveDepart(b));
    const nextAny = byReal[0];
    const nextUsual = byReal.find(st => isPinned(st.sailing, dirName)) || null;
    const leadWithUsual = nextUsual && nextUsual.sailing.depart - now <= LEAD_WITH_USUAL_MIN * MIN;
    const lead = leadWithUsual ? nextUsual : nextAny;
    const leadSpace = spaceFor(lead.sailing, dirName);
    const leadIsUsual = isPinned(lead.sailing, dirName);

    // A late boat: the big time is when to expect it, not the printed time. For a boat at our dock
    // that needs to know when it tied up; without that the printed time stays.
    const leadLate = lead.live && lead.lateMin >= 2 && !(leadSpace && leadSpace.cancelled) &&
        (lead.plan.phase !== 'atOurDock' || lead.plan.ready != null);
    hero = lead;
    hero.showExpected = leadLate;
    hero.floorMin = leadLate && lead.floor ? Math.ceil((lead.expected - now) / MIN) : null;
    setText('heroTitle', (leadIsUsual ? 'Your Usual Sailing' : 'Next Departure') + (hero.floorMin != null ? ' · No Sooner Than' : ''));
    setText('nextDeparture', fmtTime(leadLate ? lead.expected : lead.sailing.depart));

    const status = statusLine(lead, leadSpace, dirName);
    const line = document.getElementById('delayLine');
    // One line under the big time: the countdown and the boat's status together.
    document.getElementById('countdown').style.display = 'none';
    line.style.display = 'inline-block';
    line.className = 'delay-line ' + status.cls;
    hero.status = status;
    updateCountdown();

    // The map says where the boats are. Words only when there is no position to draw.
    setText('boatNow', ((lead.vessel && lead.plan) || scheduleMode) ? '' : boatLine(lead, dirName, now));
    drawMap(lead, now);
    // A line for the other boat as well, so neither one is ever a mystery.
    const leadId = lead.vessel ? lead.vessel.id : null;
    const others = liveVessels().filter(v => v.id !== leadId).slice(0, 2);
    setText('boatOther', '');

    const space = spaceText(leadSpace);
    // This sailing is full: point at the first later one that still has room.
    const hasRoom = st => { const sp = spaceFor(st.sailing, dirName); return !!sp && !sp.cancelled && sp.driveUp > 0; };
    const leadFull = !!leadSpace && !leadSpace.cancelled && leadSpace.driveUp != null && leadSpace.driveUp <= 0;
    const roomy = leadFull ? byReal.find(st => st !== lead && effectiveDepart(st) >= effectiveDepart(lead) && hasRoom(st)) : null;
    const pill = document.getElementById('spacePill');
    if (space) {
        pill.textContent = roomy ? `Full · next with space ${fmtTime(roomy.sailing.depart)}`
            : (space.text === 'Cancelled' || space.text === 'Full') ? space.text : `${space.text} car spaces left${space.asOf}`;
        pill.className = 'vessel-name space-pill ' + space.cls;
        pill.style.display = 'inline-block';
    } else {
        pill.textContent = 'No car count yet';
        pill.className = 'vessel-name space-pill';
        pill.style.display = 'inline-block';
    }

    // The other boat worth knowing about.
    const firstSpace = spaceFor(pending[0].sailing, dirName);
    const passed = pool.find(st => st !== lead && st.sailing.depart < lead.sailing.depart);
    if (pending[0] !== lead && firstSpace && firstSpace.cancelled && pending[0].sailing.depart < lead.sailing.depart) {
        altRow.textContent = `The ${fmtTime(pending[0].sailing.depart)} sailing is cancelled.`;
        altRow.classList.add('active');
    } else if (roomy) {
        // Say when the boat with room will really go, and how much room it has.
        let text = `Next with space: ${fmtTime(roomy.sailing.depart)}`;
        if (roomy.live && roomy.lateMin >= 2) text += `, ${roomy.floor ? 'no sooner than' : 'leaving about'} ${fmtTime(roomy.expected)}`;
        altRow.textContent = `${text} · ${spaceFor(roomy.sailing, dirName).driveUp} car spaces`;
        altRow.classList.add('active');
    } else if (lead === nextAny && passed) {
        // An earlier sailing whose boat is so far behind that this one should go first.
        altRow.textContent = `The ${fmtTime(passed.sailing.depart)} sailing is further behind: no sooner than ${fmtTime(effectiveDepart(passed))}.`;
        altRow.classList.add('active');
    } else if (lead !== nextAny) {
        altRow.textContent = `Sooner boat: ${describeShort(nextAny, dirName)}`;
        altRow.classList.add('active');
    } else if (lead.live && lead.plan.phase === 'atOurDock' && lead.lateMin >= 10 && byReal.find(st => st !== lead)) {
        // The boat at our dock is badly held up: say what the other boat is doing.
        altRow.textContent = `Next boat: ${describeShort(byReal.find(st => st !== lead), dirName)}`;
        altRow.classList.add('active');
    } else if (nextUsual && nextUsual !== lead) {
        altRow.textContent = `Your next usual: ${describeShort(nextUsual, dirName)}`;
        altRow.classList.add('active');
    }

    renderList(pending, lead, dirName);
    updateCountdown();
}

function describeShort(state, dirName) {
    const parts = [fmtTime(state.sailing.depart)];
    if (state.sailing.vesselName) parts.push(state.sailing.vesselName);
    if (state.live && state.lateMin >= 2) parts.push(`about ${state.lateMin} min late`);
    const space = spaceText(spaceFor(state.sailing, dirName));
    if (space) parts.push(space.text === 'Cancelled' || space.text === 'Full' ? space.text : `${space.text} car spaces`);
    return parts.join(' · ');
}

function renderList(pending, lead, dirName) {
    const list = document.getElementById('scheduleList');
    list.innerHTML = '';
    const anyPinned = pending.some(st => isPinned(st.sailing, dirName));
    document.getElementById('pinHint').style.display = anyPinned ? 'none' : 'block';

    const shown = showAll ? pending : pending.slice(0, 5);
    const button = document.getElementById('showAllBtn');
    button.style.display = pending.length > 5 ? 'inline-block' : 'none';
    button.textContent = showAll ? 'Show fewer' : `Show all ${pending.length} remaining`;

    shown.forEach((state, index) => {
        const pinned = isPinned(state.sailing, dirName);
        const item = document.createElement('div');
        item.className = 'schedule-item';

        const left = document.createElement('div');
        const time = document.createElement('div');
        time.className = 'schedule-time';
        time.textContent = fmtTime(state.sailing.depart);
        const vessel = document.createElement('div');
        vessel.className = 'schedule-vessel';
        vessel.textContent = state.sailing.vesselName || 'TBD';
        left.append(time, vessel);

        const right = document.createElement('div');
        right.className = 'schedule-right';
        const notes = document.createElement('div');

        const tag = state === lead ? (pinned ? 'YOURS' : 'NEXT') : '';
        if (tag) {
            const tagEl = document.createElement('div');
            tagEl.className = 'schedule-tag';
            tagEl.textContent = tag;
            notes.append(tagEl);
        }
        const space = spaceText(spaceFor(state.sailing, dirName));
        if (space) {
            const spaceEl = document.createElement('div');
            spaceEl.className = 'schedule-note ' + (space.cls === 'good' ? '' : space.cls);
            spaceEl.textContent = (space.text === 'Cancelled' || space.text === 'Full') ? space.text : `${space.text} car spaces`;
            notes.append(spaceEl);
        }
        if (state.live && state.lateMin >= 2 && !(space && space.cancelled)) {
            const lateEl = document.createElement('div');
            lateEl.className = 'schedule-note warning';
            lateEl.textContent = `about ${state.lateMin} min late`;
            notes.append(lateEl);
        }

        const star = document.createElement('button');
        star.className = 'pin-btn' + (pinned ? ' pinned' : '');
        star.textContent = pinned ? '★' : '☆';
        star.setAttribute('aria-label', (pinned ? 'Remove from' : 'Add to') + ' my usual sailings');
        const key = pinKey(state.sailing);
        star.addEventListener('click', () => togglePin(key, dirName));

        right.append(notes, star);
        item.append(left, right);
        list.appendChild(item);
    });
}

function toggleShowAll() {
    showAll = !showAll;
    render();
}

function setHeroLine(text) {
    const s = hero.status;
    setText('delayLine', !s ? text : s.alone ? s.text : s.text ? `${text} · ${s.text}` : text);
}

// Ticks every second.
function updateCountdown() {
    if (!hero) return;
    const now = Date.now();
    if (hero.floorMin != null) {
        // The boat has not left the far dock, so this does not count down: it is the least it can be.
        const m = hero.floorMin;
        setHeroLine(`At least ${m >= 60 ? Math.floor(m / 60) + 'h ' + (m % 60) + 'm' : m + 'm'} away`);
        return;
    }
    const late = hero.live && hero.lateMin >= 2;
    const target = late ? hero.expected : hero.sailing.depart;
    const diff = target - now;

    if (diff <= 0) {
        const atDock = hero.plan && hero.plan.phase === 'atOurDock';
        // Once the estimate has run out, show a fact in place of a guess: how long the boat has sat.
        // A boat that came in early gets five minutes of "any minute" first. With no record of when
        // it tied up, all we can say after ten minutes is that it is still there.
        const known = atDock && hero.plan.ready != null && hero.vessel && hero.vessel.arrivedAt != null;
        const cameInLate = known && hero.plan.ready > hero.sailing.depart;
        let text;
        if (known && now - hero.plan.ready >= (cameInLate ? 0 : 5 * MIN)) {
            text = `At the dock ${Math.max(1, Math.round((now - hero.vessel.arrivedAt) / MIN))} min`;
        } else if (atDock) {
            text = (!known && hero.lateMin >= 10) ? 'Still at the dock' : 'Leaving any minute';
        } else {
            text = hero.live ? 'Due any minute' : 'Departing now';
        }
        setHeroLine(text);
        return;
    }
    const minutes = Math.floor(diff / MIN);
    const seconds = Math.floor((diff % MIN) / 1000);
    let text;
    if (minutes >= 60) {
        text = `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
    } else if (late) {
        text = `${Math.max(1, minutes)}m`;
    } else {
        text = `${minutes}m ${seconds}s`;
    }
    setHeroLine(late ? `In about ${text}` : `In ${text}`);
}

// ---------- alerts, direction, camera, sharing ----------

function showError(message) {
    const alertBanner = document.getElementById('alertBanner');
    setText('alertTitle', 'Connection Issue');
    setText('alertText', message);
    alertBanner.classList.add('active', 'error');
}

function cameraFor(dirName) {
    return dirName === 'bainbridge-seattle'
        ? { url: 'https://wsdot.com/Travel/Real-time/Map/?featuretype=camera&featureid=9040', label: 'Bainbridge Terminal - Holding Lot' }
        : { url: 'https://wsdot.com/Travel/Real-time/Map/?featuretype=camera&featureid=9035', label: 'Seattle - Colman Dock' };
}

function setDirection(direction, button) {
    currentDirection = direction;
    showAll = false;
    document.querySelectorAll('.direction-btn').forEach(btn => btn.classList.remove('active'));
    button.classList.add('active');

    if (cameraVisible) {
        const camera = cameraFor(direction);
        const frame = document.getElementById('cameraFrame');
        frame.src = 'about:blank';
        setTimeout(() => { frame.src = camera.url; }, 100);
        setText('cameraLocation', camera.label);
    }

    render();          // both directions are already loaded, so switch at once
    loadFerryData();   // then freshen
}

function toggleCamera() {
    cameraVisible = !cameraVisible;
    const frame = document.getElementById('cameraFrame');
    document.getElementById('cameraView').style.display = cameraVisible ? 'block' : 'none';
    setText('cameraButtonText', cameraVisible ? 'Hide Camera' : 'View Parking Camera');
    if (cameraVisible) {
        const camera = cameraFor(currentDirection);
        frame.src = '';
        setTimeout(() => { frame.src = camera.url; }, 100);
        setText('cameraLocation', camera.label);
    } else {
        frame.src = '';
    }
}

function shareFerry(button) {
    if (!hero) return;
    const d = DIRS[currentDirection];
    const route = `${d.fromName} to ${d.toName}`;
    const boat = hero.sailing.vesselName ? ` on the ${hero.sailing.vesselName}` : '';
    let shareText = `Taking the ${fmtTime(hero.sailing.depart)} ferry (${route})${boat}.`;
    if (hero.live && hero.lateMin >= 2) {
        shareText += ` Running about ${hero.lateMin} min late, expect ${fmtTime(hero.expected)}.`;
    } else if (hero.live) {
        shareText += ' On time so far.';
    }

    if (navigator.share) {
        navigator.share({
            title: 'Ferry Update',
            text: shareText,
            url: 'https://bainbridge-ferry-tracker.vercel.app'
        }).catch(err => {
            if (err.name !== 'AbortError') fallbackShare(shareText, button);
        });
    } else {
        fallbackShare(shareText, button);
    }
}

function fallbackShare(text, button) {
    const fullText = text + '\n\nCheck schedule: https://bainbridge-ferry-tracker.vercel.app';
    if (navigator.clipboard) {
        navigator.clipboard.writeText(fullText).then(() => {
            if (!button) return;
            const original = button.innerHTML;
            button.innerHTML = '<span>Copied to clipboard! 📋</span>';
            button.style.background = '#34c759';
            button.style.color = 'white';
            button.style.borderColor = '#34c759';
            setTimeout(() => {
                button.innerHTML = original;
                button.style.background = 'white';
                button.style.color = '#14724d';
                button.style.borderColor = '#14724d';
            }, 2000);
        });
    } else {
        const textarea = document.createElement('textarea');
        textarea.value = fullText;
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);
        alert('Ferry info copied to clipboard!');
    }
}

window.addEventListener('load', init);
