import { describe, expect, it } from "vitest";
import { coverageOf, indexRoster, whoIsFree } from "../src/shared/who-free";
import type { RosterBusy, RosterPerson, WeekRoster } from "../src/shared/types";

const at = (hhmm: string, date = "2026-11-24") => Date.parse(`${date}T${hhmm}:00+08:00`);
const row = (personId: string, from: string, to: string, reason: RosterBusy["reason"] = "course", label = "课"): RosterBusy => ({
  personId,
  startsAt: `2026-11-24T${from}:00+08:00`,
  endsAt: `2026-11-24T${to}:00+08:00`,
  reason,
  label,
});
const roster = (people: RosterPerson[], busy: RosterBusy[], reference: RosterBusy[] = []): WeekRoster => ({
  weekStart: "2026-11-23",
  termId: "t1",
  termName: "秋",
  weekIndex: 13,
  people,
  busy,
  reference,
});
const person = (id: string, extra: Partial<RosterPerson> = {}): RosterPerson => ({ id, fullName: id, coverage: "full", ...extra });

describe("coverageOf", () => {
  it("treats a week outside any term and a person without timetable as unknown", () => {
    expect(coverageOf({ hasData: true, weeks: [1, 2, 3] }, null, null)).toEqual({ coverage: "no_term" });
    expect(coverageOf(undefined, 13, 18)).toEqual({ coverage: "none" });
    expect(coverageOf({ hasData: false, weeks: [] }, 13, 18)).toEqual({ coverage: "none" });
  });

  it("only trusts a single-week screenshot for the weeks it shows", () => {
    expect(coverageOf({ hasData: true, weeks: [9, 9] }, 9, 18)).toEqual({ coverage: "full" });
    expect(coverageOf({ hasData: true, weeks: [9] }, 13, 18)).toEqual({ coverage: "partial", knownWeeks: [9], referenceWeek: 9 });
    expect(coverageOf({ hasData: true, weeks: [14, 7] }, 13, 18)).toEqual({ coverage: "partial", knownWeeks: [7, 14], referenceWeek: 14 });
  });

  it("trusts normal timetables, short terms and timetables without fixed times", () => {
    expect(coverageOf({ hasData: true, weeks: [7, 8, 9, 10] }, 18, 18)).toEqual({ coverage: "full" });
    expect(coverageOf({ hasData: true, weeks: [1] }, 3, 5)).toEqual({ coverage: "full" });
    expect(coverageOf({ hasData: true, weeks: [] }, 13, 18)).toEqual({ coverage: "full" });
  });
});

describe("whoIsFree", () => {
  const index = indexRoster(
    roster(
      [
        person("free"),
        person("class"),
        person("after"),
        person("leave", { coverage: "none" }),
        person("nodata", { coverage: "none" }),
        person("week9free", { coverage: "partial", knownWeeks: [9], referenceWeek: 9 }),
        person("week9busy", { coverage: "partial", knownWeeks: [9], referenceWeek: 9 }),
      ],
      [
        row("class", "14:30", "16:00", "course", "高等数学"),
        row("class", "15:00", "15:30", "assignment", "值班"),
        row("after", "16:00", "17:40"),
        row("leave", "13:00", "15:00", "leave", "看病"),
      ],
      [row("week9busy", "15:20", "16:00", "course", "体育"), row("week9free", "16:20", "17:50", "course", "基础会计")],
    ),
  );

  it("splits people into free, busy and unknown for the asked interval", () => {
    const result = whoIsFree(index, at("14:00"), at("16:00"));
    // 16:00 才开始的课不算冲突；确定的请假优先于「没有课表」。
    expect(result.free).toEqual(["free", "after"]);
    expect(result.busy).toEqual([
      { personId: "class", reason: "course", label: "高等数学" },
      { personId: "leave", reason: "leave", label: "看病" },
    ]);
    expect(result.unknown).toEqual([
      { personId: "nodata", coverage: "none" },
      { personId: "week9free", coverage: "partial", knownWeeks: [9], reference: { week: 9, busy: false, label: null } },
      { personId: "week9busy", coverage: "partial", knownWeeks: [9], reference: { week: 9, busy: true, label: "体育" } },
    ]);
  });

  it("answers any other interval from the same data and ignores empty intervals", () => {
    expect(whoIsFree(index, at("16:00"), at("17:00")).busy.map((b) => b.personId)).toEqual(["after"]);
    expect(whoIsFree(index, at("08:00"), at("10:00")).free).toEqual(["free", "class", "after"]);
    expect(whoIsFree(index, at("10:00"), at("10:00"))).toEqual({ free: [], busy: [], unknown: [] });
  });
});
