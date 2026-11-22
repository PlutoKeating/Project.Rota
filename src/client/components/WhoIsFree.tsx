import { useEffect, useMemo, useRef, useState } from "react";
import type { ListResponse, PersonView, WeekRoster } from "../../shared/types";
import { indexRoster, whoIsFree, type WhoFreeUnknown } from "../../shared/who-free";
import { api } from "../lib/api";
import { addDays, isoDate, weekdayName } from "../lib/format";
import { useAsync } from "../lib/hooks";
import { useOrgsState, usePeriodsState, useTermsState } from "../lib/resources";
import { Button } from "./Button";
import { BUSY_LABELS, Chip, csvCell, isActiveMember, type WorkDraft } from "./FreeWindowFinder";
import { Spinner } from "./Spinner";
import { useToast } from "./Toast";
import { clockToMinutes, minutesToClock, mondayOf, WeekNav } from "./WeekTimetable";

const STORAGE_KEY = "rota:who-free:v1";

interface Row {
  key: number;
  label: string;
  start: number;
  end: number;
}

interface Selection {
  /** 0=周一 … 6=周日。 */
  day: number;
  from: number;
  to: number;
}

const SEGMENTS: { id: string; label: string; test: (row: Row) => boolean }[] = [
  { id: "am", label: "上午", test: (row) => row.start < 12 * 60 },
  { id: "pm", label: "下午", test: (row) => row.start >= 12 * 60 && row.start < 18 * 60 },
  { id: "eve", label: "晚上", test: (row) => row.start >= 18 * 60 },
];

/** 没有学期节次时按整点显示 08:00–22:00。 */
const HOURLY: Row[] = Array.from({ length: 14 }, (_, i) => ({ key: i + 8, label: `${i + 8}`, start: (i + 8) * 60, end: (i + 9) * 60 }));

function loadOrgIds(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null") as { orgIds?: unknown } | null;
    return Array.isArray(raw?.orgIds) ? raw.orgIds.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function unknownText(item: WhoFreeUnknown): string {
  if (item.coverage === "no_term") return "这一周不在学期内";
  if (item.coverage === "none") return "没有课表";
  const weeks = item.knownWeeks?.join("、") ?? "个别";
  if (!item.reference) return `只有第 ${weeks} 周的课表`;
  return item.reference.busy
    ? `只有第 ${weeks} 周的课表，那一周这个时段有课${item.reference.label ? `（${item.reference.label}）` : ""}`
    : `只有第 ${weeks} 周的课表，那一周这个时段没课`;
}

/**
 * 谁有空：点课表里的时间，立刻列出有空、没空和不确定的人。
 * 一周的数据只取一次，之后每次点击都在本地计算。
 */
export function WhoIsFree({ onArrange }: { onArrange: (draft: WorkDraft) => void }) {
  const toast = useToast();
  const orgs = useOrgsState();
  const persons = useAsync(() => api.get<ListResponse<PersonView>>("/persons"), []);
  const terms = useTermsState();
  const periods = usePeriodsState(terms.current?.id ?? null);
  const today = isoDate();

  const [orgIds, setOrgIds] = useState<string[]>(loadOrgIds);
  // 周末打开时多半在问下周。
  const [weekStart, setWeekStart] = useState(() => {
    const monday = mondayOf(today);
    return addDays(today, 0) >= addDays(monday, 5) ? addDays(monday, 7) : monday;
  });
  const [sel, setSel] = useState<Selection | null>(null);
  const [custom, setCustom] = useState<{ start: string; end: string } | null>(null);
  const drag = useRef<{ day: number; row: number; moved: boolean } | null>(null);
  const panel = useRef<HTMLElement>(null);

  function chooseOrgs(next: string[]): void {
    setOrgIds(next);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ orgIds: next }));
    } catch {
      // 不可写时只在本次生效。
    }
  }

  const orgList = orgs.data?.items ?? [];
  // 没选过部门时默认全部部门；没有部门时就是全部在册人员。
  const activeOrgIds = useMemo(() => {
    const valid = orgIds.filter((id) => orgList.some((org) => org.id === id));
    return valid.length ? valid : orgList.map((org) => org.id);
  }, [orgIds, orgList]);
  const people = useMemo(() => {
    const all = (persons.data?.items ?? []).filter((p) => p.status === "active");
    if (orgList.length === 0) return all;
    return all.filter((p) => activeOrgIds.some((orgId) => isActiveMember(p, orgId, today)));
  }, [persons.data, orgList.length, activeOrgIds, today]);
  const ids = useMemo(() => people.map((p) => p.id), [people]);
  const idsKey = ids.join(",");

  const roster = useAsync(
    async () => (ids.length ? api.post<WeekRoster>("/who-free", { personIds: ids, weekStart }) : null),
    [idsKey, weekStart],
  );
  const data = roster.data && roster.data.weekStart === weekStart && roster.data.people.length === ids.length ? roster.data : null;
  const index = useMemo(() => (data ? indexRoster(data) : null), [data]);

  const rows = useMemo<Row[]>(() => {
    const items = periods.data?.items ?? [];
    if (items.length === 0) return HOURLY;
    return [...items]
      .sort((a, b) => a.periodIndex - b.periodIndex)
      .map((p) => ({ key: p.periodIndex, label: String(p.periodIndex), start: clockToMinutes(p.startTime), end: clockToMinutes(p.endTime) }));
  }, [periods.data]);
  const byPeriod = (periods.data?.items.length ?? 0) > 0;

  const dates = useMemo(() => Array.from({ length: 7 }, (_, i) => addDays(weekStart, i)), [weekStart]);
  const ms = (date: string, minutes: number) => Date.parse(`${date}T${minutesToClock(minutes)}:00+08:00`);

  // 每个格子有空的人数。
  const counts = useMemo(() => {
    if (!index) return null;
    return dates.map((date) => rows.map((row) => whoIsFree(index, ms(date, row.start), ms(date, row.end)).free.length));
  }, [index, dates, rows]);

  useEffect(() => {
    const up = () => {
      // click 在 pointerup 之后触发，稍后再清，好让 click 知道刚才是拖动。
      window.setTimeout(() => (drag.current = null), 0);
    };
    window.addEventListener("pointerup", up);
    return () => window.removeEventListener("pointerup", up);
  }, []);
  useEffect(() => {
    if (sel && sel.to >= rows.length) setSel(null);
  }, [rows.length, sel]);

  function select(next: Selection | null): void {
    setSel(next);
    setCustom(null);
  }

  function clickCell(day: number, row: number): void {
    if (drag.current?.moved) return;
    if (sel && sel.day === day) {
      if (row === sel.from - 1) return select({ day, from: row, to: sel.to });
      if (row === sel.to + 1) return select({ day, from: sel.from, to: row });
      if (row === sel.from && row === sel.to) return select(null);
    }
    select({ day, from: row, to: row });
  }

  const range = sel
    ? {
        date: dates[sel.day]!,
        start: custom ? clockToMinutes(custom.start) : rows[sel.from]!.start,
        end: custom ? clockToMinutes(custom.end) : rows[sel.to]!.end,
      }
    : null;
  const valid = !!range && range.end > range.start;
  const result = index && range && valid ? whoIsFree(index, ms(range.date, range.start), ms(range.date, range.end)) : null;
  const nameOf = (id: string) => data?.people.find((p) => p.id === id)?.fullName ?? id;
  const total = ids.length;
  const title = range
    ? `${weekdayName(sel!.day + 1)} ${range.date.slice(5)} ${minutesToClock(range.start)}–${minutesToClock(range.end)}`
    : "";
  const rowsText =
    sel && byPeriod && !custom
      ? sel.from === sel.to
        ? `第 ${rows[sel.from]!.label} 节`
        : `第 ${rows[sel.from]!.label}–${rows[sel.to]!.label} 节`
      : "";

  async function copy(text: string, done: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(done);
    } catch {
      toast.error("复制失败，请手动选中名单复制");
    }
  }

  function fullText(): string {
    if (!result) return "";
    const lines = [`${title} 有空 ${result.free.length} 人：${result.free.map(nameOf).join("、") || "无"}`];
    if (result.unknown.length)
      lines.push(`不确定 ${result.unknown.length} 人：${result.unknown.map((u) => `${nameOf(u.personId)}（${unknownText(u)}）`).join("、")}`);
    if (result.busy.length)
      lines.push(
        `没空 ${result.busy.length} 人：${result.busy.map((b) => `${nameOf(b.personId)}（${BUSY_LABELS[b.reason]}${b.label ? `·${b.label}` : ""}）`).join("、")}`,
      );
    return lines.join("\n");
  }

  function exportCsv(): void {
    if (!result || !range) return;
    const lines: unknown[][] = [
      ["姓名", "状态", "说明"],
      ...result.free.map((id) => [nameOf(id), "有空", ""]),
      ...result.unknown.map((u) => [nameOf(u.personId), "不确定", unknownText(u)]),
      ...result.busy.map((b) => [nameOf(b.personId), "没空", `${BUSY_LABELS[b.reason]}${b.label ? `·${b.label}` : ""}`]),
    ];
    const text = "﻿" + lines.map((line) => line.map(csvCell).join(",")).join("\r\n") + "\r\n";
    const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `rota-who-free-${range.date}-${minutesToClock(range.start).replace(":", "")}-${minutesToClock(range.end).replace(":", "")}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  }

  const weekLabel = (() => {
    const start = terms.current?.startDate;
    if (start) {
      const week = Math.floor((Date.parse(weekStart) - Date.parse(mondayOf(start))) / (7 * 86_400_000)) + 1;
      if (week >= 1 && week <= (terms.current?.weekCount ?? 0)) return `第 ${week} 周`;
    }
    return `${weekStart.slice(5)} 起`;
  })();
  const thisMonday = mondayOf(today);
  const segments = SEGMENTS.map((segment) => {
    const hits = rows.map((row, i) => (segment.test(row) ? i : -1)).filter((i) => i >= 0);
    return { ...segment, from: hits[0], to: hits.at(-1) };
  }).filter((segment): segment is typeof segment & { from: number; to: number } => segment.from !== undefined);
  const loading = persons.loading || orgs.loading || (ids.length > 0 && !data && !roster.error);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {orgList.length > 1 ? (
            orgList.map((org) => (
              <Chip
                key={org.id}
                active={activeOrgIds.includes(org.id)}
                onClick={() => {
                  const next = activeOrgIds.includes(org.id) ? activeOrgIds.filter((id) => id !== org.id) : [...activeOrgIds, org.id];
                  chooseOrgs(next.length ? next : [org.id]);
                }}
              >
                {org.name}
              </Chip>
            ))
          ) : (
            <span className="text-sm font-medium">{orgList[0]?.name ?? "全部人员"}</span>
          )}
          <span className="text-sm text-slate-500">共 {total} 人</span>
        </div>
        <WeekNav
          label={
            <span>
              {weekLabel}
              <span className="ml-1.5 text-xs font-normal text-slate-500">
                {weekStart.slice(5)} – {addDays(weekStart, 6).slice(5)}
              </span>
            </span>
          }
          onPrev={() => setWeekStart(addDays(weekStart, -7))}
          onNext={() => setWeekStart(addDays(weekStart, 7))}
        >
          <Button size="sm" variant="ghost" disabled={weekStart === thisMonday} onClick={() => setWeekStart(thisMonday)}>
            本周
          </Button>
        </WeekNav>
      </div>

      {persons.error || orgs.error || roster.error ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl border border-rose-200 p-3 text-sm text-rose-700 dark:border-rose-500/40 dark:text-rose-300">
          <span>{persons.error || orgs.error || roster.error}</span>
          <Button size="sm" variant="secondary" onClick={() => (roster.error ? roster.reload() : persons.error ? persons.reload() : orgs.reload())}>
            重试
          </Button>
        </div>
      ) : !loading && total === 0 ? (
        <p className="rounded-xl bg-slate-50 p-4 text-sm text-slate-600 dark:bg-slate-800/60 dark:text-slate-300">
          还没有人员。先到「导入」或「人员」里添加，再回来查看谁有空。
        </p>
      ) : (
        <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          <section aria-label="选择时间" className="rounded-xl border border-slate-200 p-2 sm:p-3 dark:border-slate-700">
            <p className="mb-2 px-1 text-xs text-slate-500">
              数字是这个时间有空的人数。点一格选中，点相邻的格子延长；点星期选整天。
            </p>
            <div className="grid select-none grid-cols-[2.5rem_repeat(7,minmax(0,1fr))] gap-1" aria-busy={loading}>
              <span />
              {dates.map((date, day) => (
                <button
                  key={date}
                  type="button"
                  onClick={() => select({ day, from: 0, to: rows.length - 1 })}
                  aria-label={`${weekdayName(day + 1)} ${date} 全天`}
                  className={`rounded-lg px-0.5 py-1 text-center text-xs leading-tight transition hover:bg-slate-100 dark:hover:bg-slate-800 ${
                    sel?.day === day ? "bg-indigo-50 font-semibold text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300" : ""
                  }`}
                >
                  <span className="block">{weekdayName(day + 1)}</span>
                  <span className={`block tabular-nums ${date === today ? "font-semibold text-indigo-700 dark:text-indigo-300" : "text-slate-500"}`}>
                    {date === today ? "今天" : <><span className="hidden sm:inline">{date.slice(5, 8)}</span>{date.slice(8)}</>}
                  </span>
                </button>
              ))}
              {rows.map((row, r) => {
                const gap = r > 0 && SEGMENTS.findIndex((s) => s.test(row)) !== SEGMENTS.findIndex((s) => s.test(rows[r - 1]!));
                return [
                  <span key={`axis${row.key}`} className={`flex flex-col items-end justify-center pr-1 text-right leading-tight ${gap ? "mt-2" : ""}`}>
                    {byPeriod && <span className="text-xs font-medium tabular-nums">{row.label}</span>}
                    <span className="text-[10px] tabular-nums text-slate-500">{minutesToClock(row.start)}</span>
                  </span>,
                  ...dates.map((date, day) => {
                    const free = counts?.[day]?.[r];
                    const selected = !!sel && sel.day === day && r >= sel.from && r <= sel.to;
                    const ratio = free === undefined ? 0 : free / Math.max(1, total);
                    return (
                      <button
                        key={`${date}-${row.key}`}
                        type="button"
                        aria-pressed={selected}
                        aria-label={`${weekdayName(day + 1)} ${date} ${byPeriod ? `第 ${row.label} 节 ` : ""}${minutesToClock(row.start)}–${minutesToClock(row.end)}${free === undefined ? "" : `，${free} 人有空`}`}
                        onPointerDown={(e) => {
                          if (e.pointerType === "mouse" && e.button === 0) drag.current = { day, row: r, moved: false };
                        }}
                        onPointerEnter={() => {
                          const d = drag.current;
                          if (!d || d.day !== day || d.row === r) return;
                          d.moved = true;
                          select({ day, from: Math.min(d.row, r), to: Math.max(d.row, r) });
                        }}
                        onClick={() => clickCell(day, r)}
                        style={{ backgroundColor: free === undefined ? undefined : `rgba(184, 92, 33, ${(0.05 + 0.5 * ratio).toFixed(3)})` }}
                        className={`h-9 rounded-md text-sm tabular-nums text-slate-900 transition dark:text-slate-100 ${gap ? "mt-2" : ""} ${
                          free === undefined ? "bg-slate-100 dark:bg-slate-800" : ""
                        } ${selected ? "font-semibold ring-2 ring-inset ring-indigo-600 dark:ring-indigo-400" : "hover:ring-1 hover:ring-inset hover:ring-slate-400"}`}
                      >
                        {free ?? ""}
                      </button>
                    );
                  }),
                ];
              })}
            </div>
          </section>

          <section ref={panel} aria-label="名单" aria-live="polite" className="space-y-3 rounded-xl border border-slate-200 p-3 sm:p-4 lg:sticky lg:top-4 dark:border-slate-700">
            {loading ? (
              <p className="flex items-center gap-2 text-sm text-slate-500">
                <Spinner size="sm" /> 正在读取这一周的课表…
              </p>
            ) : !sel || !range ? (
              <p className="text-sm text-slate-600 dark:text-slate-300">点左边课表里的时间，这里马上列出谁有空。</p>
            ) : (
              <>
                <div className="space-y-2">
                  <p className="text-lg font-semibold tabular-nums">
                    {title}
                    {rowsText && <span className="ml-2 text-xs font-normal text-slate-500">{rowsText}</span>}
                  </p>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {segments.map((segment) => (
                      <Chip
                        key={segment.id}
                        active={!custom && sel.from === segment.from && sel.to === segment.to}
                        onClick={() => select({ day: sel.day, from: segment.from, to: segment.to })}
                      >
                        {segment.label}
                      </Chip>
                    ))}
                    <Chip active={!custom && sel.from === 0 && sel.to === rows.length - 1} onClick={() => select({ day: sel.day, from: 0, to: rows.length - 1 })}>
                      全天
                    </Chip>
                    <span className="ml-auto flex items-center gap-1 text-sm">
                      <input
                        type="time"
                        aria-label="开始时间"
                        value={minutesToClock(range.start)}
                        onChange={(e) => e.target.value && setCustom({ start: e.target.value, end: minutesToClock(range.end) })}
                        className="rounded-md border border-slate-300 bg-white px-1.5 py-1 tabular-nums dark:border-slate-700 dark:bg-slate-950"
                      />
                      –
                      <input
                        type="time"
                        aria-label="结束时间"
                        value={minutesToClock(Math.min(range.end, 1439))}
                        onChange={(e) => e.target.value && setCustom({ start: minutesToClock(range.start), end: e.target.value })}
                        className="rounded-md border border-slate-300 bg-white px-1.5 py-1 tabular-nums dark:border-slate-700 dark:bg-slate-950"
                      />
                    </span>
                  </div>
                  {range.date < today && (
                    <p className="flex flex-wrap items-center gap-2 text-xs text-amber-700 dark:text-amber-300">
                      这一天已经过去。
                      <Button size="sm" variant="secondary" onClick={() => setWeekStart(addDays(weekStart, 7))}>
                        看下{weekdayName(sel.day + 1)}
                      </Button>
                    </p>
                  )}
                </div>

                {!valid ? (
                  <p role="alert" className="text-sm text-rose-600">结束时间要晚于开始时间。</p>
                ) : (
                  result && (
                    <>
                      <div>
                        <h3 className="text-sm font-semibold text-emerald-700 dark:text-emerald-300">有空 {result.free.length} 人</h3>
                        {result.free.length > 0 ? (
                          <p className="mt-1 text-sm leading-relaxed">{result.free.map(nameOf).join("、")}</p>
                        ) : (
                          <p className="mt-1 text-sm text-slate-500">这个时间没有确认有空的人。</p>
                        )}
                        <div className="mt-2 flex flex-wrap gap-2">
                          <Button size="sm" disabled={result.free.length === 0} onClick={() => void copy(result.free.map(nameOf).join("、"), "名单已复制")}>
                            复制名单
                          </Button>
                          <Button size="sm" variant="secondary" onClick={() => void copy(fullText(), "完整结果已复制")}>
                            复制完整结果
                          </Button>
                          <Button size="sm" variant="ghost" onClick={exportCsv}>
                            导出 CSV
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={result.free.length === 0}
                            onClick={() =>
                              onArrange({
                                orgId: activeOrgIds.length === 1 ? activeOrgIds[0] : undefined,
                                date: range.date,
                                start: minutesToClock(range.start),
                                end: minutesToClock(Math.min(range.end, 1439)),
                                count: Math.min(300, result.free.length),
                                attendees: result.free.map((id) => ({ id, name: nameOf(id) })),
                              })
                            }
                          >
                            安排这些人
                          </Button>
                        </div>
                      </div>

                      {result.unknown.length > 0 && (
                        <div>
                          <h3 className="text-sm font-semibold text-amber-700 dark:text-amber-300">不确定 {result.unknown.length} 人 · 需要问本人</h3>
                          <ul className="mt-1 space-y-0.5 text-sm">
                            {result.unknown.map((item) => (
                              <li key={item.personId}>
                                {nameOf(item.personId)}
                                <span className="text-slate-500"> · {unknownText(item)}</span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {result.busy.length > 0 && (
                        <div>
                          <h3 className="text-sm font-semibold text-slate-600 dark:text-slate-300">没空 {result.busy.length} 人</h3>
                          <ul className="mt-1 space-y-0.5 text-sm">
                            {result.busy.map((item) => (
                              <li key={item.personId}>
                                {nameOf(item.personId)}
                                <span className="text-slate-500">
                                  {" "}
                                  · {BUSY_LABELS[item.reason]}
                                  {item.label ? ` ${item.label}` : ""}
                                </span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </>
                  )
                )}
              </>
            )}
          </section>
        </div>
      )}
      {/* 窄屏时名单在课表下方：底部常驻一条结果摘要，点一下跳到名单。 */}
      {result && range && (
        <button
          type="button"
          onClick={() => panel.current?.scrollIntoView({ behavior: "smooth", block: "start" })}
          className="fixed inset-x-3 bottom-20 z-20 flex items-center justify-between gap-3 rounded-xl bg-indigo-600 px-4 py-2.5 text-left text-sm text-white shadow-lg lg:hidden dark:text-slate-950"
        >
          <span className="tabular-nums">{title}</span>
          <span className="font-semibold">有空 {result.free.length} 人 · 看名单</span>
        </button>
      )}
    </div>
  );
}
