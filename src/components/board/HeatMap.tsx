"use client";

import { type MouseEvent, useLayoutEffect, useRef, useState } from "react";

import { fmtMinutes } from "@/core/intervals";
import type { BoardPayload } from "@/lib/group";
import { moveFocusByArrow } from "../gridKeys";
import { IconChevronLeft, IconChevronRight, IconMeeting } from "../icons";
import { slideIn, useThumb, waveIn } from "../motion";
import { PauseTime, PeriodTime } from "../PeriodRow";
import { type AgendaItem, agendaRuns } from "./agenda";
import type { CellDetail, Hover } from "./CellDetails";
import { useDragSelect } from "./hooks";
import type { BoardLabels } from "./labels";
import { MAX_WEEK, type WallNow, heatClass } from "./time";

type Pick = (date: string, start: number, end: number, text: string) => void;

/**
 * Карта недели. На широком экране — таблица «пары × дни»: наведение
 * показывает, кто свободен, протяжка мышью по дню ставит время в форму
 * встречи. На телефоне семь узких столбцов не читаются, поэтому там один
 * день крупными строками: у каждой пары сразу видно, кого не хватает, а дни
 * листаются чипами или свайпом.
 */
export function HeatMap({
  payload,
  week,
  onWeek,
  now,
  spot,
  loading,
  labels,
  onHover,
  onOpen,
  onPick,
}: {
  payload: BoardPayload;
  week: number;
  onWeek: (week: number) => void;
  now: WallNow | null;
  spot: number | null;
  loading: boolean;
  labels: BoardLabels;
  onHover: (hover: Hover | null) => void;
  onOpen: (detail: CellDetail) => void;
  onPick: Pick;
}) {
  const total = payload.total;
  const today = now?.day ?? payload.today;
  const [allRows, setAllRows] = useState(false);

  const select = useDragSelect(({ date, start, end }) => {
    const label = payload.days.find((entry) => entry.date === date)?.label ?? date;
    onPick(date, start, end, `${label} · ${fmtMinutes(start)}–${fmtMinutes(end)}`);
  });

  // Встречи приходят вместе с остальными данными доски: иначе при переходе
  // на следующую неделю на карте остались бы встречи текущей.
  const meetingsAt = (date: string, start: number, end: number) =>
    payload.meetings.filter((meeting) => meeting.date === date && meeting.start < end && start < meeting.end);

  // Ряды по краям дня, где не свободен никто и нет встреч, прячем: ранним
  // утром и поздним вечером карта иначе состоит из одинаковых пустых клеток.
  // Перерыв считается занятым только встречей: сам по себе он не повод показывать край дня.
  const rowUsed = (row: number) =>
    payload.days.some(
      (heatDay) =>
        (heatDay.cells[row].count > 0 && !payload.periods[row].pause) ||
        meetingsAt(heatDay.date, heatDay.cells[row].start, heatDay.cells[row].end).length > 0,
    );
  const lastRow = payload.periods.length - 1;
  let firstShown = 0;
  let lastShown = lastRow;
  if (total > 0) {
    while (firstShown < lastShown && !rowUsed(firstShown)) firstShown += 1;
    while (lastShown > firstShown && !rowUsed(lastShown)) lastShown -= 1;
  }
  const trimmable = firstShown > 0 || lastShown < lastRow;
  if (allRows) {
    firstShown = 0;
    lastShown = lastRow;
  }
  const shownRows = payload.periods
    .map((period, row) => ({ period, row }))
    .filter(({ row }) => row >= firstShown && row <= lastShown);

  /** Всё о клетке: для подсказки, окна по нажатию и классов. */
  function describe(heatDay: BoardPayload["days"][number], row: number) {
    const cell = heatDay.cells[row];
    const here = meetingsAt(heatDay.date, cell.start, cell.end);
    const detail: CellDetail = {
      date: heatDay.date,
      dayLabel: heatDay.label,
      start: cell.start,
      end: cell.end,
      count: cell.count,
      free: cell.free,
      soft: cell.soft,
      missing: cell.missing,
      meetings: here.map((meeting) => meeting.title),
    };
    const past = now !== null && (heatDay.date < now.day || (heatDay.date === now.day && cell.end <= now.min));
    const current = now !== null && heatDay.date === now.day && cell.start <= now.min && now.min < cell.end;
    return { cell, here, detail, past, current };
  }

  /**
   * Нажатие на полосу перерыва: день узнаём по столбцу под курсором и
   * открываем окно этого перерыва — с него встречу можно назначить.
   */
  function openPause(event: MouseEvent<HTMLTableCellElement>, row: number) {
    const heads = [...(event.currentTarget.closest("table")?.tHead?.rows[0].cells ?? [])].slice(1);
    const index = heads.findIndex((th) => {
      const rect = th.getBoundingClientRect();
      return event.clientX >= rect.left && event.clientX < rect.right;
    });
    const entry = payload.days[index];
    if (entry) onOpen(describe(entry, row).detail);
  }

  /** Клетка карты: день × ряд. На перерыве — только там, где на него назначена встреча. */
  function dayCell(entry: BoardPayload["days"][number], row: number) {
    const { cell, here, detail, past, current } = describe(entry, row);
    // Подпись — только в первой клетке встречи за день, дальше просто красные.
    const titled = here.filter(
      (meeting) =>
        row === firstShown ||
        !(meeting.start < entry.cells[row - 1].end && entry.cells[row - 1].start < meeting.end),
    );
    const drag = select.drag;
    const inRange =
      drag !== null &&
      drag.date === entry.date &&
      row >= Math.min(drag.from, drag.to) &&
      row <= Math.max(drag.from, drag.to);
    const classes = [
      "cell",
      here.length > 0 ? "meeting" : heatClass(cell.count, total),
      cell.mine ? "mine" : "",
      past ? "past" : "",
      inRange ? "inrange" : "",
      spot === null ? "" : cell.freeIds.includes(spot) ? "spot-on" : "spot-off",
    ];
    return (
      <td
        key={`${entry.date}-${cell.start}`}
        className={classes.filter(Boolean).join(" ")}
        style={{ "--d": payload.days.indexOf(entry) + row - firstShown } as React.CSSProperties}
        onPointerDown={(event) => {
          if (event.pointerType !== "mouse" || event.button !== 0) return;
          select.start(entry.date, { row, start: cell.start, end: cell.end });
        }}
        onPointerEnter={(event) => {
          // Подсказка — для мыши; на телефоне то же показывает окно по нажатию.
          if (event.pointerType !== "mouse") return;
          if (select.dragging()) {
            onHover(null);
            select.extend(entry.date, { row, start: cell.start, end: cell.end });
            return;
          }
          const rect = event.currentTarget.getBoundingClientRect();
          const below = rect.top < 140;
          onHover({ detail, x: rect.left + rect.width / 2, y: below ? rect.bottom : rect.top, below });
        }}
        onPointerLeave={() => onHover(null)}
        tabIndex={0}
        role="button"
        aria-label={cellLabel(detail, total, labels)}
        onClick={() => {
          if (select.shouldSkipClick()) return;
          onHover(null);
          onOpen(detail);
        }}
        onKeyDown={(event) => {
          if (moveFocusByArrow(event)) return;
          if (event.key !== " " && event.key !== "Enter") return;
          event.preventDefault();
          onOpen(detail);
        }}
      >
        {titled.length > 0 && <span className="cell-meeting">{titled[0].title}</span>}
        {cell.soft.length > 0 && here.length === 0 && <span className="soft-mark" aria-hidden="true" />}
        {current && now && (
          <span
            className="now-line"
            style={{ top: `${((now.min - cell.start) / (cell.end - cell.start)) * 100}%` }}
            title={labels.nowLabel}
            aria-hidden="true"
          />
        )}
      </td>
    );
  }

  // ---------- телефон: один день ----------
  const defaultDay = () =>
    payload.days.some((entry) => entry.date === today) ? today : (payload.days[0]?.date ?? "");
  const [mobileDay, setMobileDay] = useState(defaultDay);
  // Новая неделя — показываем её первый день (или сегодня, если он в ней).
  // Неделю узнаём по первому дню; день подгоняется прямо при отрисовке.
  const weekKey = payload.days[0]?.date;
  const [mobileWeek, setMobileWeek] = useState(weekKey);
  if (mobileWeek !== weekKey) {
    setMobileWeek(weekKey);
    setMobileDay(defaultDay());
  }
  const dayIndex = Math.max(
    0,
    payload.days.findIndex((entry) => entry.date === mobileDay),
  );
  const heatDay = payload.days[dayIndex];
  const swipe = useRef<{ x: number; y: number } | null>(null);
  // Куда переключили день на телефоне: новый приходит с той стороны.
  const dayEnter = useRef<1 | -1 | null>(null);
  const goDay = (index: number) => {
    const next = payload.days[index];
    if (!next || index === dayIndex) return;
    dayEnter.current = index > dayIndex ? 1 : -1;
    setMobileDay(next.date);
  };
  const stepDay = (delta: number) => goDay(dayIndex + delta);

  // ---------- движение ----------
  // Другая неделя приходит с той стороны, куда листали: клетки загораются
  // волной, строки дня и подпись недели сдвигаются; другой день на телефоне —
  // так же. Только после нажатия. Подложка выбранного дня скользит.
  const gridRef = useRef<HTMLDivElement>(null);
  const agendaRef = useRef<HTMLUListElement>(null);
  const daysRef = useRef<HTMLDivElement>(null);
  const weekLabelRef = useRef<HTMLSpanElement>(null);
  const shownWeek = useRef(payload.week);
  useLayoutEffect(() => {
    const direction = Math.sign(payload.week - shownWeek.current);
    shownWeek.current = payload.week;
    if (direction === 0) return;
    const side = direction > 0 ? 1 : -1;
    waveIn(gridRef.current, side);
    for (const node of [agendaRef.current, weekLabelRef.current]) slideIn(node, side);
  }, [payload.week]);
  useThumb(daysRef, heatDay?.date);
  useLayoutEffect(() => {
    const direction = dayEnter.current;
    dayEnter.current = null;
    if (direction !== null) slideIn(agendaRef.current, direction);
  }, [heatDay?.date]);
  // Раскрытые склейки одинаковых пар: «день-начало первой пары».
  const [openRuns, setOpenRuns] = useState<Set<string>>(() => new Set());
  const toggleRun = (key: string) =>
    setOpenRuns((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  /** Строка пары на телефоне: время, счётчик, кого нет. */
  function agendaRow(entry: BoardPayload["days"][number], period: BoardPayload["periods"][number], row: number) {
    const { cell, here, detail, past, current } = describe(entry, row);
    const tone = here.length > 0 ? "meeting" : heatClass(cell.count, total);
    return (
      <li key={period.start}>
        <button
          type="button"
          className={`agenda-row${period.pause ? " pause" : ""}${past ? " past" : ""}${current ? " current" : ""}`}
          aria-label={cellLabel(detail, total, labels)}
          onClick={() => onOpen(detail)}
        >
          <span className="agenda-time">
            {period.n > 0 && <b>{period.n}</b>}
            {period.pause && <span className="agenda-pause">{labels.breakShort}</span>}
            {fmtMinutes(period.start)}–{fmtMinutes(period.end)}
          </span>
          {/* Цвет — только у счётчика: текст на шкале читался бы не на всех ступенях. */}
          <span className={`agenda-count ${tone}${cell.mine ? " mine" : ""}`}>
            {here.length > 0 ? <IconMeeting size={period.pause ? 16 : 18} /> : `${cell.count}/${total}`}
          </span>
          <span className="agenda-text">
            <span className="agenda-who">{agendaWho(cell, here)}</span>
            {cell.soft.length > 0 && here.length === 0 && (
              <span className="agenda-soft">{labels.softNames.replace("{names}", cell.soft.join(", "))}</span>
            )}
          </span>
        </button>
      </li>
    );
  }

  /** Перерыв без встречи — тонкая подпись между парами, как на широком экране. */
  function agendaBreak(entry: BoardPayload["days"][number], period: BoardPayload["periods"][number], row: number) {
    const { detail } = describe(entry, row);
    return (
      <li key={period.start}>
        <button
          type="button"
          className="agenda-break"
          aria-label={cellLabel(detail, total, labels)}
          onClick={() => onOpen(detail)}
        >
          {labels.breakRow.replace("{m}", String(period.end - period.start))} · {fmtMinutes(period.start)}–
          {fmtMinutes(period.end)}
        </button>
      </li>
    );
  }

  function agendaWho(cell: BoardPayload["days"][number]["cells"][number], here: BoardPayload["meetings"]) {
    if (here.length > 0) return here.map((meeting) => meeting.title).join(", ");
    return cell.missing.length === 0 ? labels.bestAll : `${labels.missingShort} ${cell.missing.join(", ")}`;
  }

  /**
   * Строки дня с учётом склеек: одинаковые пары подряд — одна строка «1–6»,
   * нажатие раскрывает их по одной (и снова сворачивает).
   */
  function agendaList(entry: BoardPayload["days"][number]) {
    const items: AgendaItem[] = shownRows.map(({ period, row }) => {
      const { cell, here, past, current } = describe(entry, row);
      if (period.pause && here.length === 0) return { kind: "break" };
      if (here.length > 0 || current) return { kind: "row", sig: null };
      return {
        kind: "row",
        sig: [cell.count, cell.missing.join(","), cell.soft.join(","), cell.mine, past, period.pause].join("|"),
      };
    });
    return agendaRuns(items).flatMap((part) => {
      if (part.type !== "run") {
        const { period, row } = shownRows[part.index]!;
        return [part.type === "break" ? agendaBreak(entry, period, row) : agendaRow(entry, period, row)];
      }
      const first = shownRows[part.rows[0]!]!;
      const last = shownRows[part.rows[part.rows.length - 1]!]!;
      const key = `${entry.date}-${first.period.start}`;
      const open = openRuns.has(key);
      const { cell, past } = describe(entry, first.row);
      const head = (
        <li key={`run-${first.period.start}`}>
          <button
            type="button"
            className={`agenda-row agenda-run${past ? " past" : ""}${open ? " open" : ""}`}
            aria-expanded={open}
            aria-label={labels.agendaRun
              .replace("{from}", String(first.period.n))
              .replace("{to}", String(last.period.n))
              .replace("{time}", `${fmtMinutes(first.period.start)}–${fmtMinutes(last.period.end)}`)
              .replace("{count}", `${cell.count}/${total}`)}
            onClick={() => toggleRun(key)}
          >
            <span className="agenda-time">
              <b>
                {first.period.n}–{last.period.n}
              </b>
              {fmtMinutes(first.period.start)}–{fmtMinutes(last.period.end)}
            </span>
            <span className={`agenda-count ${heatClass(cell.count, total)}${cell.mine ? " mine" : ""}`}>
              {`${cell.count}/${total}`}
            </span>
            <span className="agenda-text">
              <span className="agenda-who">{agendaWho(cell, [])}</span>
              {cell.soft.length > 0 && (
                <span className="agenda-soft">{labels.softNames.replace("{names}", cell.soft.join(", "))}</span>
              )}
            </span>
            <IconChevronRight size={16} className="agenda-run-icon" />
          </button>
        </li>
      );
      if (!open) return [head];
      return [
        head,
        ...part.covered.map((index) => {
          const { period, row } = shownRows[index]!;
          return period.pause && describe(entry, row).here.length === 0
            ? agendaBreak(entry, period, row)
            : agendaRow(entry, period, row);
        }),
      ];
    });
  }

  return (
    <section className="card heatmap" aria-busy={loading}>
      <div className="card-head">
        <h2>{labels.heatTitle}</h2>
        <div className="weeknav">
          {/* «Эта неделя» — слева от стрелок: появляясь, она не сдвигает их из-под курсора. */}
          {week > 0 && (
            <button type="button" className="btn btn-sm" onClick={() => onWeek(0)}>
              {labels.weekThis}
            </button>
          )}
          <button
            type="button"
            className="btn btn-sm btn-quiet"
            aria-label={labels.weekPrev}
            disabled={week === 0}
            onClick={() => onWeek(Math.max(0, week - 1))}
          >
            <IconChevronLeft size={18} />
          </button>
          <span className="small" ref={weekLabelRef}>
            {payload.weekLabel}
          </span>
          <button
            type="button"
            className="btn btn-sm btn-quiet"
            aria-label={labels.weekNext}
            disabled={week >= MAX_WEEK}
            onClick={() => onWeek(Math.min(MAX_WEEK, week + 1))}
          >
            <IconChevronRight size={18} />
          </button>
        </div>
      </div>
      <p className="small muted heat-desktop">{labels.heatHint}</p>
      <p className="small muted heat-mobile">{labels.heatHintMobile}</p>

      {/* ============ широкий экран: вся неделя ============ */}
      <div className="gridwrap heat-desktop" ref={gridRef}>
        <table className={`week periods${select.drag ? " dragging" : ""}${spot !== null ? " spotting" : ""}`}>
          <thead>
            <tr>
              <th className="timecol" />
              {payload.days.map((entry) => (
                <th
                  key={entry.date}
                  className={entry.date === today ? "today" : undefined}
                  aria-current={entry.date === today ? "date" : undefined}
                >
                  {entry.short}
                  <br />
                  <span className="small muted">{entry.dm}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shownRows.map(({ period, row }) => {
              if (!period.pause) {
                return (
                  <tr key={period.start}>
                    <PeriodTime period={period} />
                    {payload.days.map((entry) => dayCell(entry, row))}
                  </tr>
                );
              }
              // Перерыв — сплошная полоса через всю неделю. Встреча на нём
              // выделяет в своём дне отдельную розовую клетку, соседние дни
              // остаются полосой.
              const booked = payload.days.map((entry) => meetingsAt(entry.date, period.start, period.end).length > 0);
              const text = labels.breakRow.replace("{m}", String(period.end - period.start));
              if (!booked.includes(true)) {
                return (
                  <tr key={period.start} className="pause-row">
                    <td colSpan={payload.days.length + 1} className="pause-strip" onClick={(event) => openPause(event, row)}>
                      {text}
                    </td>
                  </tr>
                );
              }
              return (
                <tr key={period.start} className="pause-row">
                  <PauseTime period={period} label={labels.breakShort} template={labels.breakRow} />
                  {pauseRuns(booked).map((run) =>
                    run.booked ? (
                      dayCell(payload.days[run.from], row)
                    ) : (
                      <td
                        key={`strip-${run.from}`}
                        colSpan={run.span}
                        className="pause-strip"
                        onClick={(event) => openPause(event, row)}
                      />
                    ),
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* ============ телефон: один день ============ */}
      {heatDay && (
        <div className="heat-mobile">
          <div className="heat-days" role="tablist" aria-label={labels.day} ref={daysRef}>
            {payload.days.map((entry, index) => (
              <button
                key={entry.date}
                type="button"
                role="tab"
                aria-selected={entry.date === heatDay.date}
                className={`daychip${entry.date === heatDay.date ? " active" : ""}${entry.date === today ? " today" : ""}`}
                onClick={() => goDay(index)}
              >
                <span>{entry.short}</span>
                <span className="daychip-date">{entry.dm}</span>
              </button>
            ))}
          </div>
          <ul
            ref={agendaRef}
            className="agenda"
            onTouchStart={(event) => {
              const touch = event.touches[0];
              swipe.current = { x: touch.clientX, y: touch.clientY };
            }}
            onTouchEnd={(event) => {
              const start = swipe.current;
              swipe.current = null;
              if (!start) return;
              const touch = event.changedTouches[0];
              const dx = touch.clientX - start.x;
              const dy = touch.clientY - start.y;
              // Свайп — заметно по горизонтали и почти без вертикали, иначе это прокрутка.
              if (Math.abs(dx) > 60 && Math.abs(dy) < 40) stepDay(dx < 0 ? 1 : -1);
            }}
          >
            {agendaList(heatDay)}
          </ul>
        </div>
      )}

      {trimmable && (
        <p className="rows-note small muted">
          {allRows ? null : <span>{labels.rowsTrimmed}</span>}
          <button type="button" className="btn btn-sm btn-quiet" onClick={() => setAllRows((value) => !value)}>
            {allRows ? labels.rowsHideEmpty : labels.rowsShowAll}
          </button>
        </p>
      )}

      <div className="legend">
        <span>{labels.legendAll}</span>
        <span className="legend-scale" aria-hidden="true">
          {["h0", "h1", "h2", "h3", "h4", "h5"].map((cls) => (
            <i key={cls} className={cls} />
          ))}
        </span>
        <span>{labels.legendNone}</span>
        <span className="legend-item">
          <i className="swatch-meeting" />
          {labels.legendMeeting}
        </span>
        <span className="legend-item">
          <i className="swatch-mine" />
          {labels.legendMine}
        </span>
        <span className="legend-item">
          <i className="swatch-soft" />
          {labels.legendSoft}
        </span>
      </div>
    </section>
  );
}

/** Подпись клетки для скринридера: день, время, сколько свободно, встречи. */
function cellLabel(detail: CellDetail, total: number, labels: BoardLabels): string {
  const meetings = detail.meetings.length > 0 ? ` · ${labels.legendMeeting}: ${detail.meetings.join(", ")}` : "";
  return `${detail.dayLabel} ${fmtMinutes(detail.start)}–${fmtMinutes(detail.end)}: ${detail.count}/${total}${meetings}`;
}

/**
 * Дни ряда-перерыва, склеенные в куски: день со встречей — отдельно, подряд
 * идущие дни без встреч — одной полосой.
 */
function pauseRuns(booked: boolean[]): { from: number; span: number; booked: boolean }[] {
  const runs: { from: number; span: number; booked: boolean }[] = [];
  booked.forEach((value, index) => {
    const last = runs[runs.length - 1];
    if (!value && last && !last.booked) last.span += 1;
    else runs.push({ from: index, span: 1, booked: value });
  });
  return runs;
}
