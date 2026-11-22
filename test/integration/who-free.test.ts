import { describe, expect, it } from "vitest";
import guards from "../../migrations/0003_assignment_guards.sql?raw";
import ddl from "../../migrations/0001_init.sql?raw";
import { loadFreeWindows, loadWeekRoster } from "../../src/worker/domain/free-windows";
import { DEFAULT_MEAL_BLOCKS } from "../../src/shared/free-windows";
import { indexRoster, whoIsFree } from "../../src/shared/who-free";
import app from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import type { WeekRoster } from "../../src/shared/types";
import { createFiles, createKv, D1Stub } from "../helpers/d1";

/**
 * 谁有空：18 周学期（2026-08-31 起），问第 13 周周二（11-24）14:00–16:00。
 * 张三课表完整且此时有课；李四课表完整没课；王五只交了第 9 周截图；赵六没有课表；钱七课表完整但已被排班。
 */

const NOW = "2026-09-01T00:00:00.000Z";
const TUESDAY = "2026-11-24";

async function run(db: D1Stub, sql: string, ...params: (string | number | null)[]): Promise<void> {
  await db.prepare(sql).bind(...params).run();
}

const dateOf = (week: number, weekday: number) =>
  new Date(Date.parse("2026-08-31T00:00:00Z") + ((week - 1) * 7 + weekday - 1) * 86_400_000).toISOString().slice(0, 10);

async function seed(): Promise<D1Stub> {
  const db = new D1Stub(ddl + guards);
  await run(db, "insert into term (id,name,start_date,week_count,timezone,status,created_at) values ('t1','2026 秋','2026-08-31',18,'Asia/Shanghai','active',?)", NOW);
  await run(db, "insert into organization (id,code,name,parent_id,kind,status,created_at,updated_at) values ('o1','XMT','新媒体部门',null,'department','active',?,null)", NOW);
  await run(db, "insert into timetable_profile (id,term_id,name,periods) values ('tp1','t1','默认','[]')");
  for (const [id, name] of [["p1", "张三"], ["p2", "李四"], ["p3", "王五"], ["p4", "赵六"], ["p5", "钱七"]] as const)
    await run(db, "insert into person (id,student_no,full_name,email,phone,status,created_at,updated_at) values (?,?,?,null,null,'active',?,null)", id, id.toUpperCase(), name, NOW);

  let seq = 0;
  async function entry(person: string, name: string, weekday: number, from: string, to: string, weeks: number[]): Promise<void> {
    const id = `te${(seq += 1)}`;
    await run(db, "insert into timetable_entry (id,person_id,term_id,profile_id,name,teacher,location,weekday,period_from,period_to,weeks,created_at) values (?,?,'t1','tp1',?,null,null,?,5,6,?,?)", id, person, name, weekday, JSON.stringify(weeks), NOW);
    for (const week of weeks) {
      const date = dateOf(week, weekday);
      await run(db, "insert into timetable_event (id,entry_id,person_id,term_id,week_index,weekday,period_index,starts_at,ends_at) values (?,?,?,'t1',?,?,5,?,?)", `${id}-${week}`, id, person, week, weekday, `${date}T${from}:00+08:00`, `${date}T${to}:00+08:00`);
    }
  }
  const allWeeks = Array.from({ length: 12 }, (_, i) => i + 7);
  await entry("p1", "高等数学", 2, "14:30", "16:00", allWeeks);
  await entry("p2", "大学英语", 3, "08:30", "10:00", allWeeks);
  await entry("p3", "基础会计", 2, "16:20", "17:50", [9]);
  await entry("p3", "体育", 4, "14:30", "16:00", [9]);
  await entry("p5", "线性代数", 1, "08:30", "10:00", allWeeks);

  await run(db, "insert into task (id,org_id,title,description,kind,status,window_start,window_end,created_at,updated_at) values ('task1','o1','拍摄',null,'one_off','open',null,null,?,null)", NOW);
  await run(db, "insert into shift (id,task_id,starts_at,ends_at,required_headcount,status,created_at) values ('sh1','task1','2026-11-24T15:00:00+08:00','2026-11-24T17:00:00+08:00',1,'open',?)", NOW);
  await run(db, "insert into assignment (id,shift_id,person_id,status,score,reason,assigned_at,assigned_by) values ('a1','sh1','p5','confirmed',null,null,?,null)", NOW);
  return db;
}

const IDS = ["p1", "p2", "p3", "p4", "p5"];
const at = (hhmm: string, date = TUESDAY) => Date.parse(`${date}T${hhmm}:00+08:00`);

describe("loadWeekRoster", () => {
  it("returns one week of busy time with each person's timetable coverage", async () => {
    const db = await seed();
    // 传这一周里的任意一天都落到周一。
    const roster = await loadWeekRoster(db as unknown as D1Database, IDS, "2026-11-26");
    expect(roster).toMatchObject({ weekStart: "2026-11-23", termId: "t1", termName: "2026 秋", weekIndex: 13 });
    expect(roster.people.map((p) => [p.fullName, p.coverage])).toEqual([
      ["张三", "full"],
      ["李四", "full"],
      ["王五", "partial"],
      ["赵六", "none"],
      ["钱七", "full"],
    ]);
    expect(roster.people[2]).toMatchObject({ knownWeeks: [9], referenceWeek: 9 });
    // 王五第 9 周的课平移到本周，仅作参考。
    expect(roster.reference.map((r) => [r.label, r.startsAt])).toEqual(
      expect.arrayContaining([
        ["基础会计", "2026-11-24T16:20:00+08:00"],
        ["体育", "2026-11-26T14:30:00+08:00"],
      ]),
    );
    expect(roster.busy.some((b) => b.personId === "p3")).toBe(false);

    const result = whoIsFree(indexRoster(roster), at("14:00"), at("16:00"));
    expect(result.free).toEqual(["p2"]);
    expect(result.busy).toEqual([
      { personId: "p1", reason: "course", label: "高等数学" },
      { personId: "p5", reason: "assignment", label: "拍摄" },
    ]);
    expect(result.unknown).toEqual([
      { personId: "p3", coverage: "partial", knownWeeks: [9], reference: { week: 9, busy: false, label: null } },
      { personId: "p4", coverage: "none" },
    ]);
    // 周四同一时段：王五参考周有体育课。
    const thursday = whoIsFree(indexRoster(roster), at("14:00", "2026-11-26"), at("16:00", "2026-11-26"));
    expect(thursday.unknown[0]).toMatchObject({ personId: "p3", reference: { week: 9, busy: true, label: "体育" } });
  });

  it("trusts a single-week timetable inside that week and marks weeks outside the term", async () => {
    const db = await seed();
    const week9 = await loadWeekRoster(db as unknown as D1Database, IDS, "2026-10-27");
    expect(week9.weekIndex).toBe(9);
    expect(week9.people[2]).toMatchObject({ coverage: "full" });
    expect(week9.reference).toEqual([]);
    expect(week9.busy.filter((b) => b.personId === "p3").map((b) => b.label).sort()).toEqual(["体育", "基础会计"]);

    const holiday = await loadWeekRoster(db as unknown as D1Database, IDS, "2027-02-02");
    expect(holiday).toMatchObject({ termId: null, weekIndex: null });
    expect(holiday.people.every((p) => p.coverage === "no_term")).toBe(true);
  });
});

describe("loadFreeWindows with partial timetables", () => {
  it("does not count a person whose timetable only covers another week", async () => {
    const db = await seed();
    const result = await loadFreeWindows(
      db as unknown as D1Database,
      {
        personIds: IDS,
        requiredPersonIds: [],
        durationMinutes: 120,
        mode: "all",
        minAttendees: null,
        mealBlocks: DEFAULT_MEAL_BLOCKS,
        fromDate: TUESDAY,
        days: 1,
        count: 1,
        dayStartMinutes: 14 * 60,
        dayEndMinutes: 16 * 60,
        weekdays: [1, 2, 3, 4, 5, 6, 7],
        bufferMinutes: 0,
      },
      Date.parse("2026-11-22T22:00:00+08:00"),
    );
    expect(result.windows[0]).toMatchObject({ free: ["p2"], unknown: ["p3", "p4"] });
    expect(result.people.find((p) => p.id === "p3")?.knownWeeks).toEqual([9]);
    expect(result.people.find((p) => p.id === "p4")?.knownWeeks).toBeUndefined();
  });
});

describe("POST /api/who-free", () => {
  function env(db: D1Stub): Env {
    return {
      DB: db as unknown as D1Database,
      FILES: createFiles() as unknown as R2Bucket,
      CONFIG: createKv() as unknown as KVNamespace,
      ASSETS: {} as Fetcher,
      APP_ENV: "test",
      AUTH_DEV_BYPASS: "true",
      OIDC_ISSUER: "https://id.example",
      OIDC_CLIENT_ID: "test",
    };
  }
  const post = (e: Env, body: unknown) =>
    app.request("/api/who-free", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, e);

  it("validates input and returns the week", async () => {
    const e = env(await seed());
    expect((await post(e, { personIds: [], weekStart: TUESDAY })).status).toBe(400);
    expect((await post(e, { personIds: ["p1"] })).status).toBe(400);
    expect((await post(e, { personIds: ["p1"], weekStart: "11/24" })).status).toBe(400);
    expect((await post(e, { personIds: ["nobody"], weekStart: TUESDAY })).status).toBe(400);
    const ok = await post(e, { personIds: IDS, weekStart: TUESDAY });
    expect(ok.status).toBe(200);
    const data = (await ok.json()) as WeekRoster;
    expect(data.weekStart).toBe("2026-11-23");
    expect(data.people).toHaveLength(5);
    expect(data.busy.length).toBeGreaterThan(0);
  });
});
