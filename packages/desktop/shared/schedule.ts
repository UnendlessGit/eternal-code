/** When a scheduled task runs. Times are local, "HH:MM"; hourly tasks use only the minutes. */
export type ScheduleKind = "hourly" | "daily" | "weekdays" | "weekly";

export interface Schedule {
  kind: ScheduleKind;
  time: string;
  /** For weekly: 0 is Sunday. */
  day?: number;
}

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function parseTime(time: string): { hours: number; minutes: number } {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  const hours = match ? Math.min(23, Number(match[1])) : 9;
  const minutes = match ? Math.min(59, Number(match[2])) : 0;
  return { hours, minutes };
}

/** The first time the schedule fires strictly after `after`. */
export function nextRun(schedule: Schedule, after: Date): Date {
  const { hours, minutes } = parseTime(schedule.time);
  const next = new Date(after);
  next.setSeconds(0, 0);
  if (schedule.kind === "hourly") {
    next.setMinutes(minutes);
    // Real hours (not clock hours), so the hour repeated when clocks go back isn't skipped.
    while (next <= after) next.setTime(next.getTime() + 3_600_000);
    return next;
  }
  // The time is set again after each day step: a step across a clock change would otherwise shift it by an hour.
  next.setHours(hours, minutes);
  if (next <= after) {
    next.setDate(next.getDate() + 1);
    next.setHours(hours, minutes);
  }
  for (let i = 0; i < 8; i++) {
    const day = next.getDay();
    const fits = schedule.kind === "daily" || (schedule.kind === "weekdays" && day >= 1 && day <= 5) || (schedule.kind === "weekly" && day === (schedule.day ?? 1));
    if (fits) return next;
    next.setDate(next.getDate() + 1);
    next.setHours(hours, minutes);
  }
  return next;
}

/** "Weekdays at 9:00", "Every hour at :30". */
export function describeSchedule(schedule: Schedule): string {
  const { hours, minutes } = parseTime(schedule.time);
  // In the user's own clock format ("9:00 AM" or "09:00").
  const clock = new Date(2000, 0, 1, hours, minutes).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  switch (schedule.kind) {
    case "hourly":
      return `Every hour at :${String(minutes).padStart(2, "0")}`;
    case "daily":
      return `Every day at ${clock}`;
    case "weekdays":
      return `Weekdays at ${clock}`;
    case "weekly":
      return `${DAY_NAMES[schedule.day ?? 1]}s at ${clock}`;
  }
}
