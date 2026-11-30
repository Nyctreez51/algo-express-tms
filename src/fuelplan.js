// fuelplan.js — Best Fuel Stops logic (Nov 29, 2026, Tree-approved build).
//
// Two jobs:
//  1. bestForTruck — rank the priced stops in the fuel_stops feed against a
//     truck's latest Motive position (same state first, then the house
//     value score: customer price + $0.004/gal per mile of distance, the
//     same detour-cost idea nearestFuelStops already uses).
//  2. routeFuelPlan — when a load is booked, plan fuel stops along the
//     pickup -> delivery corridor: best stop near the pickup, the cheapest
//     corridor stops spaced ~300-700 route-miles apart (a truck runs
//     roughly 800-1,000 miles on a fill, so this never strands a driver
//     and never stacks stops in one city), best stop near the delivery.
//     Corridor = stops within 60 mi of the straight line between the
//     geocoded pickup and delivery cities. Honest limits: distances are
//     straight-line estimates and stops are placed by city, so treat the
//     plan as guidance, not turn-by-turn routing. A load without usable
//     pickup/delivery city+state gets { available: false } — never a
//     fabricated plan.
//
// MULTI-SOURCE (Pilot / Flying J): fuel_stops carries a `network` column
// (the price source: RXO today, PILOT if priced Pilot data ever exists)
// plus a `brand` column (the chain on the sign: Pilot, Love's, TA, ...).
// Ranking here is network-blind — it ranks on the driver's actual price,
// so Pilot rows dropped into the same table through
// POST /api/v1/fuel-stops/upsert (network: 'PILOT') join the rankings
// automatically, and every display shows the network so the driver knows
// which card to use.
//
// PILOT GROUND TRUTH (do not contradict): ALGO's Pilot Flying J deal
// (account 908241, FleetOne 5274451 -> Direct Bill; agreement signed
// Nov 15, 2026, Net Price Letter Nov 18, 2026; rep Jalen Cofield) has NO
// per-stop price feed and NO email feed. Per Tree (Nov 29, 2026), Jalen
// said Pilot will keep a record of ALGO's fuel purchases and the discount
// value comes back later — most likely a rebate/credit, exact term
// unconfirmed — and as of Nov 25, 2026 the account was still not fully
// active and no discount had been issued. So: there is NOTHING Pilot to
// ingest today, and Pilot prices must never be invented. The Pilot-ready
// piece that exists NOW is purchase tracking: fuel expenses are logged
// per truck (expenses.category='fuel', with gallons + fuel_state), and
// the Fuel page shows that running record — brand read from the expense
// notes where the note names one — as the record ALGO will reconcile
// against whatever Pilot credits back later. If priced Pilot data ever
// does arrive (e.g. a Fuelbook export), it enters through the same
// upsert endpoint with network 'PILOT'; no schema change needed.

'use strict';

const { geocodeCity } = require('./geocode');

const US_STATES = new Set(('AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT ' +
  'NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC').split(' '));

// Parse "Norcross GA", "Norcross, GA", "Salt Lake City, UT" or a fuller
// address ending "..., Harrisburg, PA 17110" into { city, state }.
// Returns null when no trailing US state can be identified.
function parseCityState(str) {
  if (!str) return null;
  const s = String(str).trim().replace(/\s+/g, ' ');
  if (!s) return null;
  let m = s.match(/,\s*([A-Za-z]{2})(?:\s+\d{5}(?:-\d{4})?)?\s*$/);
  if (m && US_STATES.has(m[1].toUpperCase())) {
    const before = s.slice(0, m.index).split(',').map(x => x.trim()).filter(Boolean);
    const city = before.length ? before[before.length - 1] : '';
    if (city) return { city, state: m[1].toUpperCase() };
    return null;
  }
  m = s.match(/^(.*?)\s+([A-Za-z]{2})\s*$/);
  if (m && US_STATES.has(m[2].toUpperCase())) {
    const city = m[1].replace(/,+$/, '').trim();
    if (city) return { city, state: m[2].toUpperCase() };
  }
  return null;
}

// Chain/brand from a stop name or a free-text note. Returns null when no
// known chain matches — callers must show the raw name/notes as-is rather
// than guessing a brand.
const BRAND_PATTERNS = [
  [/FLYING\s*J/i, 'Flying J'],
  [/\bPILOT\b/i, 'Pilot'],
  [/\bONE9\b/i, 'ONE9 (Pilot)'],
  [/LOVE'?S/i, "Love's"],
  [/PETRO/i, 'Petro'],
  [/\bTA\b|TRAVELCENTERS/i, 'TA'],
  [/SPEEDWAY/i, 'Speedway'],
  [/CIRCLE\s*K/i, 'Circle K'],
  [/RACETRAC/i, 'RaceTrac'],
  [/RACEWAY/i, 'Raceway'],
  [/QUIK\s*TRIP|QUICKTRIP|KWIK\s*TRIP/i, 'QuikTrip'],
  [/CEFCO/i, 'CEFCO'],
  [/SHEETZ/i, 'Sheetz'],
  [/WAWA/i, 'Wawa'],
  [/CASEY'?S/i, "Casey's"],
  [/MAVERIK/i, 'Maverik'],
  [/KUM\s*&\s*GO/i, 'Kum & Go'],
  [/AMBEST/i, 'AmBest'],
  [/ROAD\s*RANGER/i, 'Road Ranger'],
  [/MUD\s*FLAP/i, 'Mudflap'],
  [/EFS/i, 'EFS'],
];
function brandFromText(text) {
  if (!text) return null;
  const s = String(text);
  for (const [re, brand] of BRAND_PATTERNS) if (re.test(s)) return brand;
  return null;
}
function brandFromName(name) { return brandFromText(name); }
function brandFromNotes(notes) { return brandFromText(notes); }

// Rank priced stops near a point: same state first (drivers fuel on the
// card program state lists they know), then by the value score
// nearestFuelStops already computes (price + detour cost). Cross-network:
// ranking is on price alone — the network is carried through for display.
function rankStopsNear(db, tenantId, lat, lon, state, limit = 5) {
  const cands = db.nearestFuelStops(lat, lon, 100, 60, tenantId);
  if (!state) return cands.slice(0, limit);
  const same = [], other = [];
  for (const s of cands) (String(s.state || '').toUpperCase() === state ? same : other).push(s);
  return same.concat(other).slice(0, limit);
}

// Per-truck best stops from a motive_positions row. Honest notes when the
// truck has no position or no stops are near — never invented stops.
function bestForTruck(db, tenantId, p) {
  const base = {
    unit: p.unit,
    driver_name: p.driver_name || null,
    place: p.place || null,
    recorded_at: p.recorded_at || null,
  };
  if (p.lat == null || p.lon == null || !Number.isFinite(Number(p.lat)) || !Number.isFinite(Number(p.lon))) {
    return { ...base, position: null, stops: [], note: 'No current position for this truck — cannot match stops.' };
  }
  const cs = parseCityState(p.place);
  const stops = rankStopsNear(db, tenantId, Number(p.lat), Number(p.lon), cs ? cs.state : null, 5);
  return {
    ...base,
    position: { lat: Number(p.lat), lon: Number(p.lon) },
    stops,
    note: stops.length ? null : 'No priced stops within 100 miles of this truck in the current feed.',
  };
}

const CORRIDOR_MI = 60;      // max distance from the pickup->delivery line
const ENDPOINT_MI = 50;      // "near pickup / near delivery" radius
const LEG_MIN_MI = 300;      // en-route picks sit 300-700 route-miles apart
const LEG_MAX_MI = 700;
const LEG_WIDE_MIN_MI = 200; // widened window when the tight one is empty
const LEG_WIDE_MAX_MI = 850;
const FINAL_LEG_MI = 350;    // stop adding en-route picks this close to delivery

function routeFuelPlan(db, tenantId, load) {
  const info = db.fuelFeedInfo(tenantId);
  if (!info.count) {
    return { available: false, reason: 'No fuel price feed is loaded in the TMS yet.' };
  }
  const o = parseCityState(load && load.origin);
  const d = parseCityState(load && load.destination);
  if (!o || !d) {
    return { available: false, reason: 'Route plan unavailable — this load is missing a usable pickup or delivery city/state.' };
  }
  const oll = geocodeCity(o.city, o.state);
  const dll = geocodeCity(d.city, d.state);
  if (!oll || !dll) {
    return { available: false, reason: 'Route plan unavailable — the pickup or delivery place is not in the TMS geo table.' };
  }
  const [oLat, oLon] = oll, [dLat, dLon] = dll;
  const totalMi = db.haversineMi(oLat, oLon, dLat, dLon);
  const all = db.listFuelStops(tenantId);

  // Projection helper (local equirectangular miles relative to the
  // pickup): t along the pickup->delivery segment + perpendicular
  // distance. Endpoint picks use it to reject stops that sit BEHIND the
  // pickup or BEYOND the delivery — cheap fuel the wrong way is not a
  // fuel plan.
  const meanLat = (oLat + dLat) / 2;
  const miPerLon = 69.0 * Math.cos(meanLat * Math.PI / 180);
  const segDx = (dLon - oLon) * miPerLon, segDy = (dLat - oLat) * 69.0;
  const segLen2 = segDx * segDx + segDy * segDy;
  const project = (s) => {
    const px = (s.lon - oLon) * miPerLon, py = (s.lat - oLat) * 69.0;
    const t = segLen2 ? (px * segDx + py * segDy) / segLen2 : 0;
    const tc = Math.max(0, Math.min(1, t));
    return { t, perp: Math.hypot(px - tc * segDx, py - tc * segDy) };
  };

  const shape = (s, leg, routeMi, fromPathMi) => ({
    name: s.name, brand: s.brand || brandFromName(s.name), network: s.network || 'RXO',
    location: s.location || null, city: s.city || null, state: s.state || null,
    pump_price: s.pump_price, cust_price: s.cust_price, savings: s.savings,
    leg, route_mi: Math.round(routeMi), from_path_mi: Math.round(fromPathMi),
  });
  // Endpoint pick: best VALUE near an endpoint (house score: price +
  // $0.004/gal per mile away), within ENDPOINT_MI, and — on a real lane —
  // on the route side of the endpoint (pickup picks: t in [-0.05, 0.30];
  // delivery picks: t in [0.70, 1.05], both within the corridor width).
  const bestNearEndpoint = (lat, lon, end) => {
    let best = null;
    for (const s of all) {
      const dist = db.haversineMi(lat, lon, s.lat, s.lon);
      if (dist > ENDPOINT_MI) continue;
      if (totalMi >= 100) {
        const { t, perp } = project(s);
        if (perp > CORRIDOR_MI) continue;
        if (end === 'pickup' && (t < -0.05 || t > 0.30)) continue;
        if (end === 'delivery' && (t < 0.70 || t > 1.05)) continue;
      }
      const score = s.cust_price + 0.004 * dist;
      if (!best || score < best.score) best = { s, dist, score };
    }
    return best;
  };

  const picks = [];
  const pickIds = new Set();
  const keyOf = (s) => s.name + '|' + s.city + '|' + s.state;
  const pickup = bestNearEndpoint(oLat, oLon, 'pickup');
  if (pickup) { picks.push(shape(pickup.s, 'Near pickup', 0, pickup.dist)); pickIds.add(keyOf(pickup.s)); }

  if (totalMi >= 25) {
    const corridor = [];
    for (const s of all) {
      const { t, perp } = project(s);
      if (t < -0.02 || t > 1.02) continue;
      if (perp > CORRIDOR_MI) continue;
      corridor.push({ s, route_mi: Math.max(0, Math.min(1, t)) * totalMi, perp });
    }

    if (totalMi > 250) {
      let current = 0;
      let prevCity = pickup ? `${pickup.s.city}|${pickup.s.state}` : null;
      while (totalMi - current > FINAL_LEG_MI) {
        let window = corridor.filter(c => c.route_mi >= current + LEG_MIN_MI && c.route_mi <= current + LEG_MAX_MI);
        if (!window.length) {
          window = corridor.filter(c => c.route_mi >= current + LEG_WIDE_MIN_MI && c.route_mi <= current + LEG_WIDE_MAX_MI);
        }
        if (!window.length) break;
        window.sort((a, b) => (a.s.cust_price - b.s.cust_price) || (a.perp - b.perp));
        // Never stack two picks in the same city when the window offers another.
        const pick = window.find(c => `${c.s.city}|${c.s.state}` !== prevCity) || window[0];
        if (!pickIds.has(keyOf(pick.s))) {
          picks.push(shape(pick.s, 'En route', pick.route_mi, pick.perp));
          pickIds.add(keyOf(pick.s));
        }
        prevCity = `${pick.s.city}|${pick.s.state}`;
        current = pick.route_mi;
      }
    }

    const delivery = bestNearEndpoint(dLat, dLon, 'delivery');
    if (delivery && !pickIds.has(keyOf(delivery.s))) {
      picks.push(shape(delivery.s, 'Near delivery', totalMi, delivery.dist));
    }
  }

  if (!picks.length) {
    return { available: false, reason: 'No priced stops found along this route in the current feed.' };
  }
  picks.sort((a, b) => a.route_mi - b.route_mi);
  return {
    available: true,
    feed_date: info.feed_date,
    origin: { city: o.city, state: o.state, lat: oLat, lon: oLon },
    destination: { city: d.city, state: d.state, lat: dLat, lon: dLon },
    distance_mi: Math.round(totalMi),
    distance_basis: 'straight-line estimate between pickup and delivery cities',
    stops: picks,
  };
}

module.exports = { parseCityState, brandFromName, brandFromNotes, rankStopsNear, bestForTruck, routeFuelPlan };
