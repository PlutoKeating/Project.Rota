import { coverageOf, type CoverageData, type CoverageVerdict } from "../../shared/who-free";
import { dbAll } from "../lib/core";
import { weekIndexOf } from "./time";

/**
 * 课表覆盖：某人在某学期有没有课表、实际覆盖哪些周。
 * 「找时间」「谁有空」和排班候选共用，保证三处对「不确定」的判断一致。
 */

export interface CoverageTerm {
  id: string;
  name: string;
  startDate: string;
  weekCount: number;
}

export interface CoverageIndex {
  terms: CoverageTerm[];
  /** 这一天属于哪个学期的第几周；不在任何学期内返回 null。 */
  locate(date: string): { term: CoverageTerm; week: number } | null;
  /** 此人的课表能否回答这一天有没有空。 */
  verdict(personId: string, date: string): CoverageVerdict;
}

/** personIdsJson 为人员 ID 的 JSON 数组（json_each 绑定，避免超出 SQL 参数上限）。 */
export async function loadCoverage(db: D1Database, personIdsJson: string): Promise<CoverageIndex> {
  const [terms, rows] = await Promise.all([
    dbAll<CoverageTerm>(
      db,
      "select id, name, start_date, week_count from term where start_date is not null and week_count is not null order by start_date desc",
    ),
    // week_index 为空的行只表示「有课表条目」；其余每行是一个实际有课的周。
    dbAll<{ personId: string; termId: string; weekIndex: number | null }>(
      db,
      `select person_id, term_id, null as week_index from enrollment
        where status = 'active' and person_id in (select value from json_each(?))
       union
       select person_id, term_id, null from timetable_entry
        where person_id in (select value from json_each(?))
       union
       select e.person_id, e.term_id, s.week_index
         from enrollment e
         join course_meeting m on m.course_id = e.course_id
         join course_occurrence o on o.meeting_id = m.id
         join slot s on s.id = o.slot_id
        where e.status = 'active' and e.person_id in (select value from json_each(?))
       union
       select person_id, term_id, week_index from timetable_event
        where person_id in (select value from json_each(?))`,
      personIdsJson,
      personIdsJson,
      personIdsJson,
      personIdsJson,
    ),
  ]);

  const data = new Map<string, CoverageData>();
  for (const row of rows) {
    const key = `${row.personId}|${row.termId}`;
    let item = data.get(key);
    if (!item) data.set(key, (item = { hasData: true, weeks: [] }));
    if (row.weekIndex !== null) item.weeks.push(row.weekIndex);
  }

  const locate = (date: string) => {
    for (const term of terms) {
      const week = weekIndexOf(date, term.startDate, term.weekCount);
      if (week !== null) return { term, week };
    }
    return null;
  };

  return {
    terms,
    locate,
    verdict(personId, date) {
      const hit = locate(date);
      if (!hit) return { coverage: "no_term" };
      return coverageOf(data.get(`${personId}|${hit.term.id}`), hit.week, hit.term.weekCount);
    },
  };
}
