import type {
  FreeWindowMode,
  FreeWindowPerson,
  FreeWindowsResult,
  MealBlock,
  RosterBusy,
  RosterPerson,
  WeekRoster,
} from "../../shared/types";
import {
  CELL_MINUTES,
  DEFAULT_MEAL_BLOCKS,
  buildDays,
  normalizeMealBlocks,
  findFreeWindows,
  toLocalIso,
  type BusyInterval,
  type TimeInterval,
} from "../../shared/free-windows";
import { badRequest, dbAll } from "../lib/core";
import { loadCoverage } from "./coverage";
import { addDays, isoWeekday } from "./time";

/** 固定北京时间（见 ARCHITECTURE「已知边界」）。 */
const OFFSET_MINUTES = 480;
const MINUTE_MS = 60_000;

export interface FreeWindowsQuery {
  personIds: string[];
  requiredPersonIds: string[];
  durationMinutes: number;
  mode: FreeWindowMode;
  minAttendees: number | null;
  mealBlocks: MealBlock[];
  fromDate?: string;
  days: number;
  count: number;
  dayStartMinutes: number;
  dayEndMinutes: number;
  weekdays: number[];
  bufferMinutes: number;
}

/** 管理 → 规则里配置的饭点；没配置或配置损坏时用默认值。 */
export async function loadMealBlocks(config: KVNamespace): Promise<MealBlock[]> {
  const raw = await config.get("settings");
  if (!raw) return DEFAULT_MEAL_BLOCKS;
  try {
    const parsed = JSON.parse(raw) as { mealBlocks?: unknown };
    if (parsed.mealBlocks === undefined) return DEFAULT_MEAL_BLOCKS;
    const meals = normalizeMealBlocks(parsed.mealBlocks);
    return typeof meals === "string" ? DEFAULT_MEAL_BLOCKS : meals;
  } catch {
    return DEFAULT_MEAL_BLOCKS;
  }
}

/**
 * [from, to)（带偏移的 ISO）内与之相交的全部占用：课程 occurrence（停课除外）、个人课表事件、
 * 已批准请假/黑名单、任意部门的有效排班。ids 为人员 ID 的 JSON 数组。
 */
export async function loadBusyRows(db: D1Database, ids: string, from: string, to: string): Promise<RosterBusy[]> {
  type Row = { personId: string; startsAt: string; endsAt: string; label: string | null };
  const [courseRows, eventRows, leaveRows, assignmentRows] = await Promise.all([
    dbAll<Row>(
      db,
      `select e.person_id, s.starts_at, s.ends_at, c.name as label
         from enrollment e
         join course c on c.id = e.course_id
         join course_meeting m on m.course_id = c.id
         join course_occurrence o on o.meeting_id = m.id
         join slot s on s.id = o.slot_id
        where e.status = 'active' and o.status != 'cancelled'
          and e.person_id in (select value from json_each(?))
          and julianday(s.starts_at) < julianday(?) and julianday(s.ends_at) > julianday(?)`,
      ids, to, from,
    ),
    dbAll<Row>(
      db,
      `select e.person_id, e.starts_at, e.ends_at, t.name as label
         from timetable_event e
         join timetable_entry t on t.id = e.entry_id
        where e.person_id in (select value from json_each(?))
          and julianday(e.starts_at) < julianday(?) and julianday(e.ends_at) > julianday(?)`,
      ids, to, from,
    ),
    dbAll<Row & { kind: string }>(
      db,
      `select person_id, starts_at, ends_at, kind, reason as label
         from unavailability
        where status = 'approved'
          and person_id in (select value from json_each(?))
          and julianday(starts_at) < julianday(?) and julianday(ends_at) > julianday(?)`,
      ids, to, from,
    ),
    dbAll<Row>(
      db,
      `select a.person_id, s.starts_at, s.ends_at, t.title as label
         from assignment a
         join shift s on s.id = a.shift_id
         join task t on t.id = s.task_id
        where a.status in ('proposed', 'confirmed', 'completed') and s.status != 'cancelled'
          and a.person_id in (select value from json_each(?))
          and julianday(s.starts_at) < julianday(?) and julianday(s.ends_at) > julianday(?)`,
      ids, to, from,
    ),
  ]);
  const pick = (row: Row, reason: RosterBusy["reason"]): RosterBusy => ({
    personId: row.personId,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    reason,
    label: row.label,
  });
  return [
    ...courseRows.map((row) => pick(row, "course")),
    ...eventRows.map((row) => pick(row, "course")),
    ...leaveRows.map((row) => pick(row, row.kind === "blacklist" ? "blacklist" : "leave")),
    ...assignmentRows.map((row) => pick(row, "assignment")),
  ];
}

async function loadNames(db: D1Database, personIds: string[], ids: string): Promise<Map<string, string>> {
  const rows = await dbAll<{ id: string; fullName: string }>(
    db,
    "select id, full_name from person where id in (select value from json_each(?))",
    ids,
  );
  const names = new Map(rows.map((row) => [row.id, row.fullName]));
  const missing = personIds.filter((id) => !names.has(id));
  if (missing.length > 0) throw badRequest(`人员不存在：${missing.slice(0, 5).join("、")}`);
  return names;
}

/** 参考周最多查这么多个不同的周，避免每人一条 SQL。 */
const MAX_REFERENCE_WEEKS = 6;

/**
 * 「谁有空」的一周数据：每个人的课表可信度与本周全部占用。
 * 课表只导入了个别周的人，把离本周最近的已知周的课程平移过来作参考（不算确定占用）。
 * 只读，不写库。
 */
export async function loadWeekRoster(db: D1Database, personIds: string[], anyDate: string): Promise<WeekRoster> {
  const ids = JSON.stringify(personIds);
  const weekStart = addDays(anyDate, 1 - isoWeekday(anyDate));
  const iso = (date: string) => `${date}T00:00:00+08:00`;
  const [names, busy, coverage] = await Promise.all([
    loadNames(db, personIds, ids),
    loadBusyRows(db, ids, iso(weekStart), iso(addDays(weekStart, 7))),
    loadCoverage(db, ids),
  ]);

  // 一周通常整周在同一学期内；跨学期边界时以周一为准，周一不在学期内再看周日。
  const located = coverage.locate(weekStart) ?? coverage.locate(addDays(weekStart, 6));
  const anchor = located ? addDays(located.term.startDate, (located.week - 1) * 7) : weekStart;
  const people: RosterPerson[] = personIds.map((id) => {
    const verdict = coverage.verdict(id, anchor);
    return { id, fullName: names.get(id) ?? id, ...verdict };
  });

  const reference: RosterBusy[] = [];
  if (located) {
    const byWeek = new Map<number, string[]>();
    for (const person of people) {
      if (person.coverage !== "partial" || person.referenceWeek === undefined) continue;
      const list = byWeek.get(person.referenceWeek);
      if (list) list.push(person.id);
      else byWeek.set(person.referenceWeek, [person.id]);
    }
    const weeks = [...byWeek.entries()].slice(0, MAX_REFERENCE_WEEKS);
    const shifted = await Promise.all(
      weeks.map(async ([week, members]) => {
        const start = addDays(located.term.startDate, (week - 1) * 7);
        const rows = await loadBusyRows(db, JSON.stringify(members), iso(start), iso(addDays(start, 7)));
        const delta = (located.week - week) * 7 * 86_400_000;
        return rows
          .filter((row) => row.reason === "course")
          .map((row) => ({
            ...row,
            startsAt: toLocalIso(Date.parse(row.startsAt) + delta),
            endsAt: toLocalIso(Date.parse(row.endsAt) + delta),
          }));
      }),
    );
    reference.push(...shifted.flat());
    const covered = new Set(weeks.flatMap(([, members]) => members));
    for (const person of people) if (person.coverage === "partial" && !covered.has(person.id)) delete person.referenceWeek;
  }

  return {
    weekStart,
    termId: located?.term.id ?? null,
    termName: located?.term.name ?? null,
    weekIndex: located?.week ?? null,
    people,
    busy,
    reference,
  };
}

/**
 * 取数并计算共同空闲时段。忙碌 = 课程 occurrence + 个人课表事件 + 已批准请假/黑名单
 * + 任意部门的有效排班；当天没有学期覆盖、此人在该学期没有任何课表数据、
 * 或课表只导入了个别周且不含当天所在周时记为未知（规则见 shared/who-free.ts 的 coverageOf）。
 * 一次性按时间范围取回所有人的区间，计算在内存里完成（见 shared/free-windows.ts）。
 */
export async function loadFreeWindows(
  db: D1Database,
  query: FreeWindowsQuery,
  now = Date.now(),
): Promise<FreeWindowsResult> {
  const ids = JSON.stringify(query.personIds);
  const names = await loadNames(db, query.personIds, ids);
  const requiredSet = new Set(query.requiredPersonIds);
  const people: FreeWindowPerson[] = query.personIds.map((id) => ({
    id,
    fullName: names.get(id) ?? id,
    required: requiredSet.has(id),
  }));

  const days = buildDays({
    now,
    days: query.days,
    dayStartMinutes: query.dayStartMinutes,
    dayEndMinutes: query.dayEndMinutes,
    weekdays: query.weekdays,
    fromDate: query.fromDate,
    offsetMinutes: OFFSET_MINUTES,
  });
  const rangeStart = days[0]?.start ?? now;
  const rangeEnd = days.at(-1)?.end ?? now;
  const base = {
    rangeStart: toLocalIso(rangeStart),
    rangeEnd: toLocalIso(rangeEnd),
    cellMinutes: CELL_MINUTES,
    durationMinutes: query.durationMinutes,
    mode: query.mode,
    minAttendees: query.mode === "quorum" ? query.minAttendees : null,
    mealBlocks: query.mealBlocks,
    people,
  };
  if (days.length === 0) return { ...base, windows: [], heatmap: [], emptyReason: "no_days", bestAttendees: 0 };

  const buffer = query.bufferMinutes * MINUTE_MS;
  const from = toLocalIso(rangeStart - buffer);
  const to = toLocalIso(rangeEnd + buffer);

  const [rows, coverage] = await Promise.all([loadBusyRows(db, ids, from, to), loadCoverage(db, ids)]);

  const busy = new Map<string, BusyInterval[]>();
  for (const row of rows) {
    const start = Date.parse(row.startsAt) - buffer;
    const end = Date.parse(row.endsAt) + buffer;
    if (!(end > start)) continue;
    const item = { start, end, reason: row.reason, label: row.label };
    const list = busy.get(row.personId);
    if (list) list.push(item);
    else busy.set(row.personId, [item]);
  }

  // 当天不在学期内、此人没有课表、或课表只导入了个别周且不含这一周 → 未知。
  const unknown = new Map<string, TimeInterval[]>();
  for (const day of days) {
    for (const person of people) {
      const verdict = coverage.verdict(person.id, day.date);
      if (verdict.coverage === "full") continue;
      if (verdict.knownWeeks) person.knownWeeks = verdict.knownWeeks;
      const list = unknown.get(person.id);
      const item = { start: day.start, end: day.end };
      if (list) list.push(item);
      else unknown.set(person.id, [item]);
    }
  }

  const result = findFreeWindows({
    people,
    days,
    busy,
    unknown,
    count: query.count,
    durationMinutes: query.durationMinutes,
    mode: query.mode,
    minAttendees: query.minAttendees ?? undefined,
    meals: query.mealBlocks,
    offsetMinutes: OFFSET_MINUTES,
  });
  return { ...base, ...result };
}
