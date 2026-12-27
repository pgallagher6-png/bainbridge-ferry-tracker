// Live boat positions and drive-up car space for the Seattle / Bainbridge route,
// read from Washington State Ferries and trimmed to what the page needs.
// All times go out as plain milliseconds so the page never has to guess a time zone.

const API_KEY = process.env.WSDOT_API_KEY || '079993b1-9cc5-4cbd-b871-8c375d65ba7c';
const BASE = 'https://www.wsdot.wa.gov/ferries/api';
const BAINBRIDGE = 3;
const SEATTLE = 7;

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

export default async function handler(req, res) {
  const [vessels, bainbridge, seattle] = await Promise.allSettled([
    getJson('/vessels/rest/vessellocations'),
    getJson(`/terminals/rest/terminalsailingspace/${BAINBRIDGE}`),
    getJson(`/terminals/rest/terminalsailingspace/${SEATTLE}`)
  ]);

  const problems = [vessels, bainbridge, seattle]
    .filter(r => r.status === 'rejected')
    .map(r => String(r.reason && r.reason.message || r.reason));

  const body = {
    fetchedAt: Date.now(),
    vessels: vessels.status === 'fulfilled' && Array.isArray(vessels.value)
      ? vessels.value.filter(onRoute).map(trimVessel) : null,
    space: {
      [BAINBRIDGE]: bainbridge.status === 'fulfilled' ? trimSpace(bainbridge.value, SEATTLE) : null,
      [SEATTLE]: seattle.status === 'fulfilled' ? trimSpace(seattle.value, BAINBRIDGE) : null
    },
    problems
  };

  res.setHeader('Access-Control-Allow-Origin', '*');
  // Everyone looking at the page within the same 15 seconds shares one call to WSF.
  res.setHeader('Cache-Control', 'public, s-maxage=15, stale-while-revalidate=30');
  res.status(200).json(body);
}
