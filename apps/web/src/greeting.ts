/** The New page's greeting: a phrase picked for the time of day, with the user's name when known. */

const ANY = ["What should we work on?", "What's next?", "Where were we?", "What are we building today?", "What are we dreaming up today?", "Pick up where we left off?"];
const NAMED = ["Good to see you, {n}. What's next?", "Welcome back, {n}.", "What are we building, {n}?", "Ready when you are, {n}."];
const MORNING = ["Good morning, {n}.", "Morning. What's first?"];
const AFTERNOON = ["Good afternoon, {n}.", "Afternoon. What's next?"];
const EVENING = ["Good evening, {n}.", "Evening. What's on your mind?"];
const LATE = ["Burning the midnight oil, {n}?", "Late one tonight?"];

export function greetings(name: string | undefined, hour: number): string[] {
  const timed = hour >= 5 && hour < 12 ? MORNING : hour >= 12 && hour < 18 ? AFTERNOON : hour >= 18 && hour < 23 ? EVENING : LATE;
  const all = [...ANY, ...NAMED, ...timed];
  const n = name?.trim();
  // Without a name, only phrases that read well without one.
  return n ? all.map((p) => p.replace("{n}", n)) : all.filter((p) => !p.includes("{n}"));
}

export function greeting(name: string | undefined, date = new Date(), rand = Math.random()): string {
  const list = greetings(name, date.getHours());
  return list[Math.min(list.length - 1, Math.floor(rand * list.length))]!;
}
