import type { FreeWindowBusyReason, RosterBusy, RosterCoverage, WeekRoster } from "./types";

/**
 * 谁有空：给定一个时间段，把人分成「有空 / 没空 / 不确定」。
 *
 * 与「找时间」相反的方向：那边是给定人找时间，这里是给定时间找人。
 * 服务端一次返回一周的占用（WeekRoster），前端点任意格子都在本地即时计算，不再往返。
 *
 * 纯函数，不依赖运行时；Worker、前端与测试共用。
 */

/** 课表只覆盖这么少的周、而学期又足够长时，认为它只是个别周的截图，其他周不能据此判断。 */
export const SPARSE_MAX_WEEKS = 2;
export const SPARSE_MIN_TERM_WEEKS = 6;

/** 某人在某学期的课表数据：是否有任何条目，以及实际有课的周次。 */
export interface CoverageData {
  hasData: boolean;
  weeks: number[];
}

export interface CoverageVerdict {
  coverage: RosterCoverage;
  knownWeeks?: number[];
  referenceWeek?: number;
}

/**
 * 判断某人的课表能否回答「第 week 周有没有空」。
 * - 不在学期内 → no_term；学期内没有任何课表条目 → none；
 * - 只在 1–2 个周有课、学期不少于 6 周、且不含这一周 → partial（典型：只交了一张单周截图）；
 * - 其余 → full。有条目但没有任何固定时段（如只有无固定时间的课）也算 full。
 */
export function coverageOf(data: CoverageData | undefined, week: number | null, termWeeks: number | null): CoverageVerdict {
  if (week === null || termWeeks === null) return { coverage: "no_term" };
  if (!data?.hasData) return { coverage: "none" };
  const weeks = [...new Set(data.weeks)].sort((a, b) => a - b);
  const sparse = weeks.length >= 1 && weeks.length <= SPARSE_MAX_WEEKS && termWeeks >= SPARSE_MIN_TERM_WEEKS;
  if (!sparse || weeks.includes(week)) return { coverage: "full" };
  let referenceWeek = weeks[0]!;
  for (const candidate of weeks) if (Math.abs(candidate - week) < Math.abs(referenceWeek - week)) referenceWeek = candidate;
  return { coverage: "partial", knownWeeks: weeks, referenceWeek };
}

interface Interval {
  start: number;
  end: number;
  reason: FreeWindowBusyReason;
  label: string | null;
}

export interface RosterIndex {
  roster: WeekRoster;
  busy: Map<string, Interval[]>;
  reference: Map<string, Interval[]>;
}

function group(rows: RosterBusy[]): Map<string, Interval[]> {
  const map = new Map<string, Interval[]>();
  for (const row of rows) {
    const start = Date.parse(row.startsAt);
    const end = Date.parse(row.endsAt);
    if (!(end > start)) continue;
    const item = { start, end, reason: row.reason, label: row.label };
    const list = map.get(row.personId);
    if (list) list.push(item);
    else map.set(row.personId, [item]);
  }
  for (const list of map.values()) list.sort((a, b) => a.start - b.start);
  return map;
}

/** 解析一次时间并按人分组，之后每次查询只做区间比较。 */
export function indexRoster(roster: WeekRoster): RosterIndex {
  return { roster, busy: group(roster.busy), reference: group(roster.reference) };
}

export interface WhoFreeBusy {
  personId: string;
  reason: FreeWindowBusyReason;
  label: string | null;
}

export interface WhoFreeUnknown {
  personId: string;
  coverage: Exclude<RosterCoverage, "full">;
  knownWeeks?: number[];
  /** partial：参考周同一时段的情况。 */
  reference?: { week: number; busy: boolean; label: string | null };
}

export interface WhoFreeResult {
  /** 课表可信且整段没有任何安排。 */
  free: string[];
  /** 时段内有确定安排，带最早一条原因。 */
  busy: WhoFreeBusy[];
  /** 课表缺失或不覆盖这一周，无法判断。 */
  unknown: WhoFreeUnknown[];
}

const first = (list: Interval[] | undefined, start: number, end: number): Interval | undefined =>
  list?.find((item) => item.start < end && item.end > start);

/** [start, end)（毫秒时间戳）内谁有空。确定的占用优先于「不确定」：请了假的人即使没课表也算没空。 */
export function whoIsFree(index: RosterIndex, start: number, end: number): WhoFreeResult {
  const result: WhoFreeResult = { free: [], busy: [], unknown: [] };
  if (!(end > start)) return result;
  for (const person of index.roster.people) {
    const hit = first(index.busy.get(person.id), start, end);
    if (hit) {
      result.busy.push({ personId: person.id, reason: hit.reason, label: hit.label });
      continue;
    }
    if (person.coverage === "full") {
      result.free.push(person.id);
      continue;
    }
    const unknown: WhoFreeUnknown = { personId: person.id, coverage: person.coverage };
    if (person.knownWeeks) unknown.knownWeeks = person.knownWeeks;
    if (person.coverage === "partial" && person.referenceWeek !== undefined) {
      const ref = first(index.reference.get(person.id), start, end);
      unknown.reference = { week: person.referenceWeek, busy: !!ref, label: ref?.label ?? null };
    }
    result.unknown.push(unknown);
  }
  return result;
}
