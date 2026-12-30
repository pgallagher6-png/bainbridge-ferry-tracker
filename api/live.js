// Live boat positions and drive-up car space for the Seattle / Bainbridge route,
// read from Washington State Ferries and trimmed to what the page needs.
// All times go out as plain milliseconds so the page never has to guess a time zone.

const API_KEY = process.env.WSDOT_API_KEY || '079993b1-9cc5-4cbd-b871-8c375d65ba7c';
const BASE = 'https://www.wsdot.wa.gov/ferries/api';
const BAINBRIDGE = 3;
const SEATTLE = 7;
const ROUTE = 5; // Seattle / Bainbridge Island

const MIN = 60000;

// Two things WSF stops telling us the moment we most want them:
//   - the car count for a sailing, which it drops once the printed time passes, even if the boat
//     is still loading at the dock
//   - when a boat tied up, which is what says how soon a late boat can leave again
// Both are remembered here for as long as this copy of the function stays warm. That is best
// effort only (a cold start forgets), so the page keeps its own copy on the phone as well.
const spaceMemory = {}; // "terminal:depart" -> { row, seenAt }
const boatMemory = {};  // vessel id -> last state seen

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

// WSF writes dates as "/Date(1798397700000-0800)/"
function toMs(value) {
  const match = /\/Date\((-?\d+)/.exec(value || '');
  return match ? Number(match[1]) : null;
}

async function getJson(path) {
  const response = await fetch(`${BASE}${path}?apiaccesscode=${API_KEY}`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) throw new Error(`WSF answered ${response.status} for ${path}`);
  return response.json();
}

function onRoute(v) {
  const routes = Array.isArray(v.OpRouteAbbrev) ? v.OpRouteAbbrev : [];
  if (routes.includes('sea-bi')) return true;
  const ends = [BAINBRIDGE, SEATTLE];
  return ends.includes(v.DepartingTerminalID) && ends.includes(v.ArrivingTerminalID);
}

function trimVessel(v) {
  return {
    id: v.VesselID,
    name: v.VesselName,
    inService: v.InService !== false,
    atDock: v.AtDock === true,
    from: v.DepartingTerminalID ?? null,
    to: v.ArrivingTerminalID ?? null,
    leftDock: toMs(v.LeftDock),
    eta: toMs(v.Eta),
    scheduledDeparture: toMs(v.ScheduledDeparture),
    lat: v.Latitude ?? null,
    lon: v.Longitude ?? null,
    speed: v.Speed ?? null,
    arrivedAt: null, // filled in by noteArrival when known
    timeStamp: toMs(v.TimeStamp)
  };
}

// One row per departure from a terminal: how many drive-up spaces are left.
function trimSpace(terminal, otherTerminalId) {
  const rows = [];
  for (const d of (terminal && terminal.DepartingSpaces) || []) {
    const forOther = (d.SpaceForArrivalTerminals || []).find(a =>
      a.TerminalID === otherTerminalId ||
      (Array.isArray(a.ArrivalTerminalIDs) && a.ArrivalTerminalIDs.includes(otherTerminalId)));
    if (!forOther) continue; // a Bremerton boat at Seattle, for instance
    rows.push({
      depart: toMs(d.Departure),
      vesselId: d.VesselID,
      cancelled: d.IsCancelled === true,
      max: forOther.MaxSpaceCount ?? d.MaxSpaceCount ?? null,
      driveUp: forOther.DisplayDriveUpSpace === false ? null : (forOther.DriveUpSpaceCount ?? null)
    });
  }
  return rows;
}

// WSF writes alert text as HTML; the page wants plain words.
function plainText(html) {
  return String(html || '')
    .replace(/<\/(p|div|li|h\d)>|<br\s*\/?>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
    .replace(/&#39;|&rsquo;|&lsquo;/g, "'").replace(/&ndash;|&mdash;/g, '-')
    .replace(/&[a-z]+;/gi, ' ')
    .replace(/\s+/g, ' ').trim();
}

// Alerts that touch this route, newest first.
function trimAlerts(list) {
  return (Array.isArray(list) ? list : [])
    .filter(a => a.AllRoutesFlag === true || (Array.isArray(a.AffectedRouteIDs) && a.AffectedRouteIDs.includes(ROUTE)))
    .map(a => ({
      id: a.BulletinID,
      title: String(a.AlertFullTitle || a.RouteAlertText || 'Service alert').trim(),
      text: plainText(a.BulletinText).slice(0, 600),
      published: toMs(a.PublishDate)
    }))
    .sort((x, y) => (y.published || 0) - (x.published || 0))
    .slice(0, 8);
}

export default async function handler(req, res) {
  const [vessels, bainbridge, seattle, alerts] = await Promise.allSettled([
    getJson('/vessels/rest/vessellocations'),
    getJson(`/terminals/rest/terminalsailingspace/${BAINBRIDGE}`),
    getJson(`/terminals/rest/terminalsailingspace/${SEATTLE}`),
    getJson('/schedule/rest/alerts')
  ]);

  const problems = [vessels, bainbridge, seattle, alerts]
    .filter(r => r.status === 'rejected')
    .map(r => String(r.reason && r.reason.message || r.reason));

  const now = Date.now();
  const boats = vessels.status === 'fulfilled' && Array.isArray(vessels.value)
    ? vessels.value.filter(onRoute).map(trimVessel) : null;
  for (const v of boats || []) noteArrival(boatMemory, v, now);

  const body = {
    fetchedAt: now,
    vessels: boats,
    space: {
      [BAINBRIDGE]: bainbridge.status === 'fulfilled'
        ? withRemembered(spaceMemory, BAINBRIDGE, trimSpace(bainbridge.value, SEATTLE), now) : null,
      [SEATTLE]: seattle.status === 'fulfilled'
        ? withRemembered(spaceMemory, SEATTLE, trimSpace(seattle.value, BAINBRIDGE), now) : null
    },
    alerts: alerts.status === 'fulfilled' ? trimAlerts(alerts.value) : null,
    problems
  };

  res.setHeader('Access-Control-Allow-Origin', '*');
  // Everyone looking at the page within the same 15 seconds shares one call to WSF.
  res.setHeader('Cache-Control', 'public, s-maxage=15, stale-while-revalidate=30');
  res.status(200).json(body);
}
