import { describe, expect, it } from "vitest";
import { describeSchedule, nextRun } from "../shared/schedule";

// Wednesday 16 December 2026, 10:15 local time.
const wed = new Date(2026, 11, 16, 10, 15);

describe("scheduled task times", () => {
  it("runs daily at the time, today if it's still ahead", () => {
    expect(nextRun({ kind: "daily", time: "11:00" }, wed)).toEqual(new Date(2026, 11, 16, 11, 0));
    expect(nextRun({ kind: "daily", time: "09:00" }, wed)).toEqual(new Date(2026, 11, 17, 9, 0));
  });

  it("skips weekends for weekdays", () => {
    const friday = new Date(2026, 11, 18, 10, 0);
    expect(nextRun({ kind: "weekdays", time: "09:00" }, friday)).toEqual(new Date(2026, 11, 21, 9, 0));
  });

  it("runs weekly on its day", () => {
    expect(nextRun({ kind: "weekly", time: "08:30", day: 1 }, wed)).toEqual(new Date(2026, 11, 21, 8, 30));
  });

  it("runs hourly at the minute", () => {
    expect(nextRun({ kind: "hourly", time: "00:30" }, wed)).toEqual(new Date(2026, 11, 16, 10, 30));
    expect(nextRun({ kind: "hourly", time: "00:05" }, wed)).toEqual(new Date(2026, 11, 16, 11, 5));
  });

  it("never fires twice for the same time", () => {
    const first = nextRun({ kind: "daily", time: "11:00" }, wed);
    expect(nextRun({ kind: "daily", time: "11:00" }, first)).toEqual(new Date(2026, 11, 17, 11, 0));
  });

  it("describes schedules in words", () => {
    const clock = (h: number, m: number) => new Date(2000, 0, 1, h, m).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    expect(describeSchedule({ kind: "weekdays", time: "09:00" })).toBe(`Weekdays at ${clock(9, 0)}`);
    expect(describeSchedule({ kind: "weekly", time: "17:30", day: 5 })).toBe(`Fridays at ${clock(17, 30)}`);
    expect(describeSchedule({ kind: "hourly", time: "00:15" })).toBe("Every hour at :15");
  });
});

describe("schedules across clock changes", () => {
  it("keeps the time of day after the clocks go forward", () => {
    const zone = process.env.TZ;
    process.env.TZ = "America/New_York";
    try {
      // Clocks went forward on Sunday 14 March 2027 at 2:00.
      const friday = new Date(2027, 2, 12, 10, 0);
      const next = nextRun({ kind: "weekdays", time: "02:30" }, friday);
      expect([next.getDate(), next.getHours(), next.getMinutes()]).toEqual([15, 2, 30]);
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });
});
