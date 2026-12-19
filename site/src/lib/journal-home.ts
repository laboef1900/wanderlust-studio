import type { LiveJourney } from './journeys';
import type { Trip } from './trips';

/** Inputs are the same locale's published projections, never working membership. */
export function journalHome(trips: Trip[], journeys: LiveJourney[], cover?: Trip) {
  let chosen: LiveJourney | undefined;
  let best = -Infinity;
  for (const journey of journeys) {
    if (journey.members.length < 2) continue;
    if (journey.members.some(member => member.id === cover?.id)) {
      chosen = journey;
      break;
    }
    const latest = journey.members.reduce((date, member) => Math.max(date, member.data.date.getTime()), -Infinity);
    if (latest > best || (latest === best && chosen && journey.path < chosen.path)) {
      chosen = journey;
      best = latest;
    }
  }
  if (!chosen) return { preview: undefined, remaining: trips };
  const index = chosen.members.findIndex(member => member.id === cover?.id);
  const start = Math.max(0, Math.min(index - 1, chosen.members.length - 3));
  const members = chosen.members.slice(start, start + 3);
  const promoted = new Set(members.map(member => member.id));
  return { preview: { journey: chosen, members, start }, remaining: trips.filter(trip => !promoted.has(trip.id)) };
}
