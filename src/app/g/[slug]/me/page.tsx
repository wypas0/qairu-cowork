import { notFound, redirect } from "next/navigation";

import { AppShell } from "@/components/AppShell";
import { ConfirmSubmit } from "@/components/ConfirmSubmit";
import { DatedQuickForm } from "@/components/DatedQuickForm";
import { ExtensionHint } from "@/components/ExtensionHint";
import { HowToHint } from "@/components/HowToHint";
import { IconArrowDown } from "@/components/icons";
import { FlashToast } from "@/components/FlashToast";
import { ScrollToAnchor } from "@/components/ScrollToAnchor";
import { ScheduleEditor } from "@/components/ScheduleEditor";
import { TelegramBackButton } from "@/components/TelegramButtons";
import { type WeeklySlot, gridPeriods } from "@/core/grid";
import { fmtMinutes } from "@/core/intervals";
import { addDays, chatTz, compareDates, formatDM, formatDMY, todayIn, utcToZonedWall, weekdayOf } from "@/core/timeutils";
import * as repo from "@/db/repo";
import { WEEKDAY_NAMES, WEEKDAY_SHORT, isLang, translator } from "@/i18n";
import { pageUser } from "@/lib/gate";
import { SLOT_STEP } from "@/lib/config";
import {
  addDatedBusyAction,
  deleteDatedBusyAction,
  refreshCalendarAction,
  removeCalendarAction,
  saveCalendarAction,
} from "./actions";

export const dynamic = "force-dynamic";

/** Итог действий с календарём: ключ строки и тон тоста. */
const CALENDAR_RESULTS: Record<string, { key: string; tone: "ok" | "error" }> = {
  ok: { key: "w_cal_sub_ok", tone: "ok" },
  removed: { key: "w_cal_sub_removed", tone: "ok" },
  bad_url: { key: "w_cal_err_bad_url", tone: "error" },
  blocked: { key: "w_cal_err_blocked", tone: "error" },
  unreachable: { key: "w_cal_err_unreachable", tone: "error" },
  not_ics: { key: "w_cal_err_not_ics", tone: "error" },
  too_large: { key: "w_cal_err_too_large", tone: "error" },
};

const DATED_ERRORS: Record<string, string> = {
  date: "w_dated_err_date",
  range_order: "w_dated_err_order",
  range_long: "w_dated_err_long",
  time: "w_dated_err_time",
  past: "w_dated_err_past",
};

export default async function MySchedulePage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug } = await params;
  const query = await searchParams;
  const chat = await repo.getChatBySlug(slug);
  if (!chat) notFound();

  const user = await pageUser(`/g/${slug}/me`);
  if (!user || !(await repo.isMember(chat.chatId, user.userId))) {
    redirect(`/g/${slug}/join`);
  }

  const lang = chat.lang;
  const t = translator(lang);
  const [slots, updated] = await Promise.all([
    repo.getSlots(user.userId),
    repo.scheduleUpdatedAt([user.userId]),
  ]);
  const updatedAt = updated.get(user.userId);
  // Занятость из подключённого календаря в список разовых не выводим: её
  // десятки, и правится она в самом календаре.
  const dated = (await repo.datedSlots(user.userId)).filter((slot) => slot.source !== repo.CALENDAR_SOURCE);
  const periods = gridPeriods(chat.dayStartMin, chat.dayEndMin, SLOT_STEP);
  const today = todayIn(chatTz(chat));

  // Недельная занятость целиком — с подписями, чётностью и видом: редактор
  // сохраняет их у тех пар, клеток которых человек не трогал.
  const weekly: WeeklySlot[] = slots
    .filter((slot) => slot.weekday !== null && slot.specificDate === null && slot.dateFrom === null)
    .map((slot) => ({
      weekday: slot.weekday!,
      start: slot.startMin,
      end: slot.endMin,
      label: slot.label,
      parity: slot.weekParity,
      kind: slot.kind,
      ...(slot.validFrom && slot.validTo
        ? { from: slot.validFrom, to: slot.validTo, except: slot.exceptDates.split(",").filter(Boolean) }
        : {}),
    }));
  // Пары из кампуса идут до конца триместра — после него время освободится само.
  const validTo = weekly.reduce<string | null>((last, slot) => (slot.to && (!last || slot.to > last) ? slot.to : last), null);

  const errorKey = typeof query.err === "string" ? DATED_ERRORS[query.err] : undefined;
  const added = query.added === "1";
  const calendarResult = typeof query.cal === "string" ? CALENDAR_RESULTS[query.cal] : undefined;
  const calendarHost = user.calendarUrl ? safeHost(user.calendarUrl) : null;
  const calendarCount = user.calendarUrl ? await repo.calendarSlotCount(user.userId, today) : 0;
  const syncedWall = user.calendarSyncedAt ? utcToZonedWall(user.calendarSyncedAt, chatTz(chat)) : null;

  return (
    <>
      <ScrollToAnchor id={typeof query.at === "string" ? query.at : null} />
      {/* В Telegram назад ведёт нативная кнопка в шапке. */}
      <TelegramBackButton href={`/g/${slug}`} />
      <AppShell lang={lang} slug={slug} title={chat.title} section="me">
      <main className="wrap">
        <header className="page-head">
          <div>
            <p className="eyebrow">{chat.title}</p>
            <h1>{t("w_me_title")}</h1>
            <p className="lead">{t("w_me_lead")}</p>
            <p className="small muted" style={{ margin: "8px 0 0" }}>
              {t("w_me_shared")}
            </p>
            {/* Страница длинная: под лидом — когда обновлялось и переходы к разделам ниже сетки. */}
            <nav className="page-head-links" aria-label={t("w_me_title")}>
              {updatedAt && (
                <span className="small muted">
                  {t("w_me_updated", { date: formatDM(utcToZonedWall(updatedAt, chatTz(chat)).day) })}
                </span>
              )}
              <a className="btn btn-sm btn-quiet" href="#dated">
                <IconArrowDown size={16} />
                {t("w_dated")}
              </a>
              <a className="btn btn-sm btn-quiet" href="#calendar">
                <IconArrowDown size={16} />
                {t("w_cal_sub_title")}
              </a>
            </nav>
          </div>
        </header>
        <HowToHint id="schedule" lang={lang} />

        {validTo && (
          <p className="small muted period-note">{t("w_me_period_note", { date: formatDMY(validTo) })}</p>
        )}

        <ScheduleEditor
          slug={slug}
          backHref={`/g/${slug}`}
          periods={periods}
          initialSlots={weekly}
          weekdayNames={WEEKDAY_NAMES[isLang(lang) ? lang : "ru"]}
          weekdayShort={WEEKDAY_SHORT[isLang(lang) ? lang : "ru"]}
          campus={{ title: chat.title, lang }}
          hint={
            <ExtensionHint
              lang={lang}
              title={chat.title}
              labels={{
                install: t("w_ext_hint"),
                update: t("w_ext_hint_update"),
                how: t("w_ext_hint_how"),
                howUpdate: t("w_ext_hint_how_update"),
                later: t("w_ext_hint_later"),
                changed: t("w_ext_changed", { added: "{added}", removed: "{removed}" }),
                pull: t("w_ext_pull"),
                transferLead: t("w_ext_transfer_lead"),
                transfer: t("w_ext_transfer"),
                transferSent: t("w_ext_transfer_sent"),
              }}
            />
          }
          todayWeekday={weekdayOf(today)}
          labels={{
            paintHint: t("w_paint_hint"),
            saved: t("w_saved"),
            notFilledYet: t("w_not_filled_yet"),
            saving: t("w_saving"),
            saveError: t("w_save_error"),
            saveRetry: t("w_save_retry"),
            done: t("w_done"),
            undo: t("w_undo"),
            clear: t("w_clear"),
            busyTotal: t("w_busy_total", { h: "{h}" }),
            tplTitle: t("w_tpl_title"),
            tplEvenings: t("w_tpl_evenings"),
            tplWeekendFree: t("w_tpl_weekend_free"),
            tplWeekendBusy: t("w_tpl_weekend_busy"),
            chooseTitle: t("w_choose_title"),
            chooseLead: t("w_choose_lead"),
            chooseCampus: t("w_choose_campus"),
            chooseCampusHint: t("w_choose_campus_hint"),
            chooseCampusInstall: t("w_choose_campus_install"),
            chooseCampusUpdate: t("w_choose_campus_update"),
            chooseCampusDesktop: t("w_choose_campus_desktop"),
            chooseManual: t("w_choose_manual"),
            chooseManualHint: t("w_choose_manual_hint"),
            campusReview: t("w_campus_review", { n: "{n}" }),
            importSave: t("w_import_save"),
            importCancel: t("w_import_cancel"),
            importPending: t("w_import_pending"),
            legendFree: t("w_legend_free"),
            legendBusy: t("w_legend_busy"),
            legendSoft: t("w_legend_soft_mine"),
            brushLabel: t("w_brush_label"),
            brushBusy: t("w_brush_busy"),
            brushSoft: t("w_brush_soft"),
            breakRow: t("w_break_row", { m: "{m}" }),
            dayPick: t("w_day_pick"),
            dayAllBusy: t("w_day_all_busy"),
            dayAllFree: t("w_day_all_free"),
          }}
        />

        {/* Разовая занятость и календарь — рядом: каждая занимала всю ширину наполовину пустой. */}
        <div className="pair">
        {/* ============ разовая занятость ============ */}
        <section className="card" id="dated">
          <h2>{t("w_dated")}</h2>
          <p className="small muted">{t("w_dated_lead")}</p>

          {errorKey && (
            <div className="notice warn" role="alert">
              {t(errorKey)}
            </div>
          )}
          <FlashToast message={added && !errorKey ? t("w_dated_added") : null} params={["added"]} />

          {/* Сначала добавить (это делают чаще), потом список уже добавленного. */}
          <DatedQuickForm
            action={addDatedBusyAction.bind(null, slug)}
            today={today}
            tomorrow={addDays(today, 1)}
            labels={{
              day: t("w_dated_from"),
              today: t("w_dated_today"),
              tomorrow: t("w_dated_tomorrow"),
              other: t("w_dated_other"),
              add: t("w_dated_add_btn"),
              more: t("w_dated_more"),
              less: t("w_dated_less"),
              to: t("w_dated_to"),
              toHint: t("w_dated_to_hint"),
              label: t("w_dated_label"),
              labelPh: t("w_dated_label_ph"),
              allDay: t("w_dated_all_day"),
              start: t("w_dated_start"),
              end: t("w_dated_end"),
              timeHint: t("w_dated_time_hint"),
            }}
          />

          <div className="dated-list">
          {dated.length > 0 ? (
            <ul className="windows">
              {dated.map((slot) => {
                const last = slot.dateTo ?? slot.specificDate ?? today;
                const past = compareDates(last, today) < 0;
                const allDay = slot.startMin === 0 && slot.endMin >= 24 * 60;
                return (
                  <li key={slot.id} className={`slotrow${past ? " past" : ""}`}>
                    <div className="slotinfo">
                      <span className="when">
                        {slot.specificDate
                          ? formatDMY(slot.specificDate)
                          : `${formatDM(slot.dateFrom!)}–${formatDMY(slot.dateTo!)}`}
                      </span>{" "}
                      <span className="small muted">
                        {allDay
                          ? t("w_dated_all_day")
                          : `${fmtMinutes(slot.startMin)}–${fmtMinutes(slot.endMin)}`}
                        {slot.label ? ` · ${slot.label}` : ""}
                        {past ? ` · ${t("w_dated_past")}` : ""}
                      </span>
                    </div>
                    <form action={deleteDatedBusyAction.bind(null, slug, slot.id)}>
                      <ConfirmSubmit
                        className="btn btn-sm btn-quiet btn-danger"
                        confirm={t("w_dated_delete_confirm")}
                      >
                        {t("w_dated_delete")}
                      </ConfirmSubmit>
                    </form>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="muted small">{t("w_dated_empty")}</p>
          )}
          </div>
        </section>

        {/* ============ подписка на личный календарь ============ */}
        <section className="card" id="calendar">
          <h2>{t("w_cal_sub_title")}</h2>
          <p className="small muted">{t("w_cal_sub_lead")}</p>
          <FlashToast
            message={calendarResult ? t(calendarResult.key) : null}
            tone={calendarResult?.tone}
            params={["cal"]}
          />

          {calendarHost ? (
            <div className="calendar-status">
              <p className="calendar-host">
                <b>{t("w_cal_sub_connected", { host: calendarHost })}</b>
              </p>
              <p className="small muted">
                {user.calendarError
                  ? t(`w_cal_err_${user.calendarError}`)
                  : syncedWall
                    ? t("w_cal_sub_synced", {
                        date: formatDM(syncedWall.day),
                        time: fmtMinutes(syncedWall.minutes),
                        n: calendarCount,
                      })
                    : t("w_cal_sub_never")}
              </p>
              <div className="dated-actions">
                <form action={refreshCalendarAction.bind(null, slug)}>
                  <button className="btn btn-sm" type="submit">
                    {t("w_cal_sub_refresh")}
                  </button>
                </form>
                <form action={removeCalendarAction.bind(null, slug)}>
                  <ConfirmSubmit className="btn btn-sm btn-quiet btn-danger" confirm={t("w_cal_sub_remove_confirm")}>
                    {t("w_cal_sub_remove")}
                  </ConfirmSubmit>
                </form>
              </div>
            </div>
          ) : (
            <form action={saveCalendarAction.bind(null, slug)} className="calendar-form">
              <div className="field">
                <label htmlFor="calendar_url">{t("w_cal_sub_url")}</label>
                <input
                  id="calendar_url"
                  name="calendar_url"
                  type="url"
                  inputMode="url"
                  required
                  maxLength={2000}
                  placeholder="https://calendar.google.com/calendar/ical/…/basic.ics"
                />
              </div>
              <p className="small muted">{t("w_cal_sub_help")}</p>
              <button className="btn btn-primary" type="submit">
                {t("w_cal_sub_connect")}
              </button>
            </form>
          )}
        </section>
        </div>
      </main>
      </AppShell>
    </>
  );
}

/** Только адрес сайта из ссылки: сама ссылка — секрет, её на странице не показываем. */
function safeHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "—";
  }
}
