import { cookies } from "next/headers";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";

import { miniAppInvite } from "@/bot/site";
import { AppShell } from "@/components/AppShell";
import { Board } from "@/components/board/Board";
import { ConfirmSubmit } from "@/components/ConfirmSubmit";
import { FlashToast } from "@/components/FlashToast";
import { HowToHint } from "@/components/HowToHint";
import { GroupTabs, type GroupTabKey } from "@/components/GroupTabs";
import { CopyButton } from "@/components/CopyButton";
import { IconMore } from "@/components/icons";
import { Menu } from "@/components/Menu";
import { MeetingCard } from "@/components/MeetingCard";
import { MeetingForm } from "@/components/MeetingForm";
import { QrCode } from "@/components/QrCode";
import { ScrollToAnchor } from "@/components/ScrollToAnchor";
import { StartChecklist } from "@/components/StartChecklist";
import { fmtMinutes } from "@/core/intervals";
import { meetingIsOver, nextStart } from "@/core/recurrence";
import { lastEnded } from "@/core/attendance";
import { chatTz, formatDM, todayIn, utcToZonedWall } from "@/core/timeutils";
import * as repo from "@/db/repo";
import { ROLE_ADMIN, displayName, telegramName } from "@/db/schema";
import { LANG_NAMES, tn, translator } from "@/i18n";
import { type AdminSource, adminSources } from "@/lib/admin";
import { pageUser } from "@/lib/gate";
import {
  durationOptions,
  isOutdated,
  meetingDurationMin,
  loadGroupState,
  normalizeWeek,
  semesterCutoff,
  toBoardPayload,
} from "@/lib/group";
import { feedPath } from "@/lib/calendarFeed";
import { BEST_COOKIE, WINDOWS_COOKIE } from "@/lib/cookies";
import { formatCode } from "@/lib/invite";
import { routeTimer } from "@/lib/metrics";
import { hasBot } from "@/lib/config";
import { baseUrl } from "@/lib/url";
import {
  changeCodeAction,
  newSemesterAction,
  createMeetingAction,
  dismissNoticeAction,
  leaveGroupFromPageAction,
  remindFillAction,
  removeMemberAction,
  saveSettingsAction,
  setRoleAction,
} from "./actions";
import { inviteFriendsAction, requestFriendAction } from "../../friends/actions";
import { friendFlash } from "../../friends/flash";

export const dynamic = "force-dynamic";

const ERRORS: Record<string, string> = {
  not_admin: "w_err_not_admin",
  no_when: "w_err_no_when",
  throttled: "w_err_throttled",
  nobody_to_remind: "w_err_nobody",
  cannot_demote: "w_err_cannot_demote",
  cannot_remove: "w_err_cannot_remove",
  last_admin: "w_err_last_admin",
  empty_comment: "w_err_empty_comment",
};

export default async function GroupPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  // Время сервера на доску (все запросы к базе до разметки) — в «Качество» консоли.
  // Не найдено и переход ко вступлению не меряются: это не доска.
  const boardDone = routeTimer("board");
  const { slug } = await params;
  const query = await searchParams;
  const chat = await repo.getChatBySlug(slug);
  if (!chat) notFound();

  const user = await pageUser(`/g/${slug}`);
  if (!user || !(await repo.isMember(chat.chatId, user.userId))) {
    redirect(`/g/${slug}/join`);
  }

  const lang = chat.lang;
  const t = translator(lang);
  // Состояние карты, состав и уведомления друг от друга не зависят — одновременно.
  const [state, roster, notices] = await Promise.all([
    loadGroupState(chat, { week: normalizeWeek(query.week) }),
    repo.chatRoster(chat.chatId),
    repo.unreadNotices(chat.chatId, user.userId),
  ]);
  // Когда каждый сохранял расписание: старосте видно, кому пора обновить.
  const [sources, updatedAt] = await Promise.all([
    adminSources(chat, roster),
    repo.scheduleUpdatedAt(roster.map((entry) => entry.user.userId)),
  ]);
  const payload = toBoardPayload(state, lang, user.userId);
  const viewCookies = await cookies();
  const bestHidden = viewCookies.get(BEST_COOKIE)?.value === "hidden";
  const windowsHidden = viewCookies.get(WINDOWS_COOKIE)?.value === "hidden";
  const base = await baseUrl();
  const inviteUrl = `${base}/g/${slug}`;
  // Ссылка для чата в Telegram открывает группу сразу в мини-приложении — если оно у бота есть.
  const telegramInvite = hasBot() ? await miniAppInvite(slug).catch(() => null) : null;
  // Личная лента встреч этой группы для подписки в календаре.
  const feedUrl = `${base}${feedPath(user.userId, slug)}`;
  const webcalUrl = feedUrl.replace(/^https?:/, "webcal:");

  const isAdmin = sources.has(user.userId);
  const openMeetings = new Map(state.meetings.map((meeting) => [meeting.id, meeting]));

  // Встреча уходит в архив, когда началась (meetingIsOver). Предстоящие — по
  // времени, ближайшая первой; без точного времени — в конце.
  // Пояс группы и время начала каждой встречи считаются один раз, а не в
  // компараторе сортировки: nextStart у серии перебирает недели.
  const tz = chatTz(chat);
  const now = new Date();
  const today = todayIn(tz, now);
  const over = (meeting: (typeof state.meetings)[number]) => meetingIsOver(meeting, now, today);
  const upcomingMeetings = state.meetings
    .filter((meeting) => !over(meeting))
    .map((meeting) => ({ meeting, at: nextStart(meeting, tz, now)?.getTime() ?? Number.MAX_SAFE_INTEGER }))
    .sort((a, b) => a.at - b.at)
    .map(({ meeting }) => meeting);
  const archivedMeetings = state.meetings.filter(over);

  // Кто был на прошедших встречах (последний закончившийся повтор), а старосте —
  // сведения об участниках: сколько занят, откуда расписание, доходит ли на встречи.
  const memberIds = roster.map((entry) => entry.user.userId);
  const [attendanceRows, origins, busyMinutes, attendanceStats] = await Promise.all([
    repo.attendanceFor(archivedMeetings.map((meeting) => meeting.id)),
    isAdmin ? repo.scheduleOrigins(memberIds) : Promise.resolve(new Map<number, string>()),
    isAdmin ? repo.weeklyBusyMinutes(memberIds) : Promise.resolve(new Map<number, number>()),
    isAdmin ? repo.attendanceByUser(chat.chatId) : Promise.resolve(new Map<number, { attended: number; total: number }>()),
  ]);
  // Друзья: кто из участников уже друг, кому ушла заявка, кого из друзей
  // можно позвать сюда (их ещё нет в группе и приглашение не ждёт ответа).
  const others = memberIds.filter((id) => id !== user.userId);
  const [friendList, pendingFriends, blockedIds, invitedIds] = await Promise.all([
    repo.friendsOf(user.userId),
    repo.pendingWith(user.userId, others),
    repo.blockedIdsBy(user.userId),
    repo.invitedTo(chat.chatId, now),
  ]);
  const friendIds = new Set(friendList.map((entry) => entry.user.userId));
  const memberSet = new Set(memberIds);
  const invitableFriends = friendList.map((entry) => entry.user).filter((friend) => !memberSet.has(friend.userId));
  const attendanceOf = (meeting: (typeof state.meetings)[number]) => {
    if (meeting.status === "cancelled") return null;
    const occurrence = lastEnded(meeting, meetingDurationMin(meeting, tz), tz, now);
    if (!occurrence) return null;
    const rows = (attendanceRows.get(meeting.id) ?? []).filter((row) => row.occurrence === occurrence);
    return {
      attended: rows.filter((row) => row.attended).map((row) => row.userId),
      missed: rows.filter((row) => !row.attended).map((row) => row.userId),
      mine: rows.find((row) => row.userId === user.userId)?.attended ?? null,
    };
  };
  const originLabel = (origin: string | undefined) =>
    origin === "campus" ? t("w_member_origin_campus") : origin === "photo" ? t("w_member_origin_photo") : t("w_member_origin_manual");
  // Встречи, на которые тебя позвали, а ты ещё не ответил, — счётчик на вкладке.
  const awaitingMyAnswer = upcomingMeetings.filter(
    (meeting) =>
      meeting.status === "open" &&
      repo.inviteeIds(meeting).includes(user.userId) &&
      !(state.responses.get(meeting.id) ?? []).some((answer) => answer.userId === user.userId),
  ).length;

  const cutoff = semesterCutoff(chat);
  const outdated = (id: number) => isOutdated(updatedAt.get(id), cutoff);
  const upToDate = (id: number) => state.filledIds.has(id) && !outdated(id);
  const updatedLabel = (id: number) => {
    const at = updatedAt.get(id);
    return at ? formatDM(utcToZonedWall(at, tz).day) : "";
  };

  const filledCount = roster.filter((entry) => upToDate(entry.user.userId)).length;
  const unfilledOthers = roster.filter(
    (entry) => !upToDate(entry.user.userId) && entry.user.userId !== user.userId,
  );

  const sent = typeof query.sent === "string" ? /^(\d+)-(\d+)$/.exec(query.sent) : null;
  const errorKey = typeof query.err === "string" ? ERRORS[query.err] : undefined;
  const savedSettings = query.saved === "settings";

  // Серверные действия возвращают человека с параметром `at` — по нему
  // открываем тот же раздел, из которого он ушёл.
  const at = typeof query.at === "string" ? query.at : "";
  const initialTab: GroupTabKey = at.startsWith("meeting-")
    ? "meetings"
    : at === "members"
      ? "members"
      : savedSettings
        ? "settings"
        : "time";

  const roleLabel = (source: AdminSource) =>
    source === "creator" ? t("w_role_creator") : source === "telegram" ? t("w_role_tg_admin") : t("w_role_admin");

  const noticeText = (notice: (typeof notices)[number]) => {
    const from = notice.fromUserId !== null ? state.names.get(notice.fromUserId) ?? "—" : "—";
    const meeting = notice.meetingId !== null ? openMeetings.get(notice.meetingId) : undefined;
    const goal = meeting?.goal || meeting?.whenText || notice.text || "—";
    if (notice.kind === "meeting") return t("w_notice_meeting", { name: from, goal });
    if (notice.kind === "summary") return t("w_notice_summary", { name: from, goal });
    if (notice.kind === "conflict") return t("w_notice_conflict", { goal });
    if (notice.kind === "conflict_other") return t("w_notice_conflict_other", { name: from, goal });
    if (notice.kind === "meeting_change") {
      return t("w_notice_change", { name: from, goal, text: notice.text || "—" });
    }
    return notice.text === "semester"
      ? t("w_notice_semester", { name: from })
      : t("w_notice_fill", { name: from });
  };

  boardDone();
  return (
    <>
      <ScrollToAnchor id={typeof query.at === "string" ? query.at : null} />
      <AppShell lang={lang} slug={slug} title={chat.title} section="group">
      <main className="wrap">
        {/* «Моё расписание» живёт в навигации — сайдбаре и нижней панели,
            поэтому в заголовке кнопку не дублируем. */}
        <header className="page-head">
          <div>
            <p className="eyebrow">{t("w_eyebrow_group")}</p>
            <h1>{chat.title}</h1>
          </div>
          {/* Сколько заполнили и приглашение — раньше были только на вкладке «Участники». */}
          <div className="page-head-side">
            <span className="small muted">{t("w_members_count", { filled: filledCount, n: roster.length })}</span>
            <CopyButton value={inviteUrl} label={t("w_invite_copy")} copiedLabel={t("w_invite_copied")} small />
          </div>
        </header>

        {/* ============ итог только что сделанного действия — тостом ============ */}
        <FlashToast
          message={
            // «Новый семестр» тоже рассылает — но важнее сказать, что именно произошло.
            query.saved === "semester"
              ? t("w_semester_started")
              : sent
                ? t(sentKey(Number(sent[1]), Number(sent[2])), {
                    tg: tn(lang, "w_people", Number(sent[1])),
                    site: tn(lang, "w_people", Number(sent[2])),
                  })
                : savedSettings
                  ? t("w_saved_settings")
                : query.saved === "summary"
                  ? t("w_summary_saved")
                : query.code === "changed"
                  ? t("w_code_changed")
                  : null
          }
          params={["sent", "saved", "code"]}
        />
        <FlashToast message={errorKey ? t(errorKey) : null} tone="error" params={["err"]} />
        {/* Итог действия с друзьями: заявка участнику, приглашение, «ты в группе». */}
        <FlashToast {...friendFlash(t, query.fr)} params={["fr"]} />

        {state.filledIds.has(user.userId) && outdated(user.userId) && (
          <div className="notice notice-row" role="status">
            <span>{t("w_my_schedule_stale")}</span>
            <Link className="btn btn-sm" href={`/g/${slug}/me`}>
              {t("w_update_schedule")}
            </Link>
          </div>
        )}

        {/* Приветствие — не итог действия, а объяснение: остаётся на странице. */}
        {query.welcome === "schedule" && (
          <div className="notice" role="status">
            {t("w_welcome_schedule")}
          </div>
        )}

        {/* ============ уведомления этому человеку ============ */}
        {notices.map((notice) => (
          <div className="notice notice-row" key={notice.id}>
            <span>{noticeText(notice)}</span>
            <span className="notice-actions">
              {notice.kind === "fill_schedule" ? (
                <Link className="btn btn-sm" href={`/g/${slug}/me`}>
                  {t("w_fill_now")}
                </Link>
              ) : (
                notice.meetingId !== null && (
                  <a className="btn btn-sm" href={`#meeting-${notice.meetingId}`}>
                    {t("w_notice_open")}
                  </a>
                )
              )}
              <form action={dismissNoticeAction.bind(null, slug, notice.id)}>
                <button className="btn btn-sm btn-quiet" type="submit">
                  {t("w_dismiss")}
                </button>
              </form>
            </span>
          </div>
        ))}

        <StartChecklist
          slug={slug}
          lang={lang}
          inviteUrl={inviteUrl}
          scheduleFilled={upToDate(user.userId)}
          hasOthers={roster.length > 1}
          hasMeetings={state.meetings.length > 0}
        />

        <GroupTabs
          initial={initialTab}
          badges={{ meetings: awaitingMyAnswer }}
          labels={{
            time: t("w_tab_time"),
            meetings: t("w_tab_meetings"),
            members: t("w_tab_members"),
            settings: t("w_tab_settings"),
          }}
          panels={{
            time: (
              <>
                <HowToHint id="board" lang={lang} />
                <Board
                  slug={slug}
                  initial={payload}
                  durationOptions={durationOptions(state.duration)}
                  initialBestHidden={bestHidden}
                  initialWindowsHidden={windowsHidden}
                  labels={{
                    bestTitle: t("w_best_title"),
                    bestHide: t("w_best_hide"),
                    bestShow: t("w_best_show"),
                    rowsTrimmed: t("w_rows_trimmed"),
                    rowsShowAll: t("w_rows_show_all"),
                    rowsHideEmpty: t("w_rows_hide_empty"),
                    copyWindows: t("w_copy_windows"),
                    copiedWindows: t("w_copied_windows"),
                    copyHead: t("w_copy_head", { duration: "{duration}" }),
                    copyWithout: t("w_copy_without", { names: "{names}" }),
                    nowLabel: t("w_now"),
                    bestLead: t("w_best_lead"),
                    bestEmpty: t("w_best_empty"),
                    bestAll: t("w_best_all"),
                    moreDays: t("w_more_days", { n: "{n}" }),
                    bestCount: t("w_best_count", { n: "{n}", total: "{total}" }),
                    weekPrev: t("w_week_prev"),
                    weekNext: t("w_week_next"),
                    weekThis: t("w_week_this"),
                    whoNeeded: t("w_who_needed", { n: "{n}", total: "{total}" }),
                    whoAll: t("w_who_all"),
                    whoHint: t("w_who_hint"),
                    notFilled: t("w_not_filled"),
                    heatTitle: t("w_heat_title"),
                    heatHint: t("w_heat_hint"),
                    heatHintMobile: t("w_heat_hint_mobile"),
                    breakRow: t("w_break_row", { m: "{m}" }),
                    breakShort: t("w_break_short"),
                    legendNone: t("w_legend_none"),
                    legendAll: t("w_legend_all"),
                    legendMeeting: t("w_legend_meeting"),
                    legendMine: t("w_legend_mine"),
                    legendSoft: t("w_legend_soft"),
                    freeNames: t("w_free_names"),
                    busyNames: t("w_busy_names"),
                    softNames: t("w_soft_names", { names: "{names}" }),
                    windowsHide: t("w_windows_hide"),
                    whoWithout: t("w_who_without", { names: "{names}" }),
                    whoEveryone: t("w_who_everyone"),
                    whoHelp: t("w_who_help"),
                    whoSearch: t("w_who_search"),
                    whoDone: t("w_who_done"),
                    agendaRun: t("w_agenda_run", { from: "{from}", to: "{to}", time: "{time}", count: "{count}" }),
                    nobody: t("w_nobody"),
                    windowsTitle: t("w_windows_title"),
                    windowsEmpty: t("w_windows_empty"),
                    windowsNoData: t("w_windows_nodata"),
                    missingShort: t("w_missing_short"),
                    pick: t("w_pick"),
                    day: t("w_day"),
                    duration: t("w_duration"),
                    durationTemplate: t("w_duration_hm", { h: "{h}", m: "{m}" }),
                    hoursOnlyTemplate: t("w_duration_h", { h: "{h}" }),
                    minutesTemplate: t("w_duration_m", { m: "{m}" }),
                    variantsTemplate: t("w_variants", { n: "{n}" }),
                    close: t("w_close"),
                  }}
                />
              </>
            ),
            meetings: (
              // Слева встречи, справа «Новая встреча» и календарь группы. На телефоне
              // одна колонка: сперва кнопка новой встречи, потом список, календарь в конце.
              <>
              <HowToHint id="meetings" lang={lang} />
              <div className="split meetings-split">
                <section className="card split-new">
                  {/* На широком экране форма сразу раскрыта: место справа всё равно пустует. */}
                  <MeetingForm
                    action={createMeetingAction.bind(null, slug)}
                    openOnWide
                    labels={{
                      newMeeting: t("w_new_meeting"),
                      place: t("w_place"),
                      placePh: t("w_place_ph"),
                      goal: t("w_goal"),
                      goalPh: t("w_goal_ph"),
                      when: t("w_when"),
                      whenHint: t("w_when_hint"),
                      whenPh: t("w_when_ph"),
                      create: t("w_create_meeting"),
                      cancel: t("w_cancel"),
                      repeat: t("w_repeat"),
                      repeatUntil: t("w_repeat_until"),
                      repeatHint: t("w_repeat_hint"),
                    }}
                  />
                </section>

                <section className="card split-main">
                  <h2>{t("w_meetings")}</h2>

                  {upcomingMeetings.length === 0 && (
                    <div className="empty">
                      <h3>{t("w_meetings_empty")}</h3>
                      <p>{t("w_meetings_empty_hint")}</p>
                    </div>
                  )}

                  {upcomingMeetings.map((meeting) => (
                    <MeetingCard
                      key={meeting.id}
                      target={{ slug }}
                      lang={lang}
                      tz={tz}
                      meeting={meeting}
                      answers={state.responses.get(meeting.id) ?? []}
                      names={state.names}
                      invitees={repo.inviteeIds(meeting)}
                      viewerId={user.userId}
                      canManage={meeting.initiatorId === user.userId || isAdmin}
                    />
                  ))}

                  {/* Прошедшие и отменённые не мешают отвечать на ближайшие. */}
                  {archivedMeetings.length > 0 && (
                    <details className="past-meetings">
                      <summary className="small muted">
                        {t("w_past_meetings", { n: archivedMeetings.length })}
                      </summary>
                      {archivedMeetings.map((meeting) => (
                        <MeetingCard
                          key={meeting.id}
                          target={{ slug }}
                          lang={lang}
                          tz={tz}
                          meeting={meeting}
                          answers={state.responses.get(meeting.id) ?? []}
                          names={state.names}
                          invitees={repo.inviteeIds(meeting)}
                          viewerId={user.userId}
                          canManage={false}
                          canSummarize={
                            isAdmin ||
                            meeting.initiatorId === user.userId ||
                            repo.inviteeIds(meeting).includes(user.userId)
                          }
                          past
                          attendance={attendanceOf(meeting)}
                        />
                      ))}
                    </details>
                  )}
                </section>

                {/* Подписка: встречи сами появляются в календаре и обновляются. */}
                <section className="card split-side calendar-sub">
                  <h2>{t("w_cal_title")}</h2>
                  <p className="small muted">{t("w_cal_lead")}</p>
                  <div className="dated-actions">
                    <a
                      className="btn btn-sm"
                      href={`https://calendar.google.com/calendar/render?cid=${encodeURIComponent(webcalUrl)}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {t("w_cal_google")}
                    </a>
                    <a className="btn btn-sm" href={webcalUrl}>
                      {t("w_cal_apple")}
                    </a>
                    <CopyButton value={feedUrl} label={t("w_cal_copy")} copiedLabel={t("w_copied")} small />
                  </div>
                </section>
              </div>
              </>
            ),
            members: (
              <>
              <HowToHint id="members" lang={lang} />
              <div className="split">
                {/* ============ участники ============ */}
                <section className="card split-main" id="members">
                  <div className="card-head">
                    <h2>
                      {t("w_members")}{" "}
                      <span className="small muted">
                        {t("w_members_count", { filled: filledCount, n: roster.length })}
                      </span>
                    </h2>
                    {isAdmin && unfilledOthers.length > 0 && (
                      <form action={remindFillAction.bind(null, slug)}>
                        <button className="btn btn-sm" type="submit">
                          {t("w_remind_all", { n: unfilledOthers.length })}
                        </button>
                      </form>
                    )}
                  </div>
                  {isAdmin && <p className="small muted">{t("w_admin_hint")}</p>}

                  <ul className="roster">
                    {roster.map((entry) => {
                      const member = entry.user;
                      const filled = upToDate(member.userId);
                      const stale = state.filledIds.has(member.userId) && outdated(member.userId);
                      const source = sources.get(member.userId);
                      const self = member.userId === user.userId;
                      const siteAdmin = entry.role === ROLE_ADMIN;
                      return (
                        // Строка — сетка: точка | имя и сведения | «⋯» у правого края. Под
                        // именем — вторая строка (ник, заполнил, когда обновлял), ниже —
                        // сведения старосте и кнопки, ровно под именем. На телефоне раньше
                        // всё это было одним потоком: «⋯» висело посреди текста, кнопки и
                        // «занят … в неделю» переносились вразнобой.
                        <li className="roster-row" key={member.userId}>
                          <span className={`dot ${filled ? "ok" : stale ? "stale" : "warn"}`} aria-hidden="true" />
                          <div className="roster-who">
                            <div className="roster-name">
                              <b>{displayName(member)}</b>
                              {self && <span className="small muted">({t("w_you")})</span>}
                              {source && <span className="badge">{roleLabel(source)}</span>}
                              {!self && friendIds.has(member.userId) && (
                                <span className="badge ok">{t("w_fr_badge_friend")}</span>
                              )}
                            </div>
                            <div className="roster-meta small muted">
                              {/* Главное имя — то, что человек указал сам; рядом
                                  Telegram, чтобы его можно было найти и написать. */}
                              {telegramName(member) && telegramName(member) !== displayName(member) && (
                                <span>{telegramName(member)}</span>
                              )}
                              {stale ? (
                                <span className="badge stale">{t("w_schedule_stale")}</span>
                              ) : (
                                <span>{filled ? t("w_filled") : t("w_not_filled")}</span>
                              )}
                              {updatedLabel(member.userId) && (
                                <span>{t("w_updated_on", { date: updatedLabel(member.userId) })}</span>
                              )}
                            </div>
                          </div>
                          {/* Друзья: в строке — только тихая метка «друг» у имени; действия
                              (добавить, карточка, ответить) — в меню «⋯» у правого края. */}
                          {!self && !blockedIds.has(member.userId) && (
                              <div className="roster-friend">
                                <Menu
                                  label={t("w_fr_menu_member", { name: displayName(member) })}
                                  icon={<IconMore size={18} />}
                                  className="icon-btn icon-btn-sm"
                                >
                                  {friendIds.has(member.userId) ? (
                                    <Link className="menu-item" href={`/friends/${member.userId}`}>
                                      {t("w_fr_menu_card")}
                                    </Link>
                                  ) : pendingFriends.out.has(member.userId) ? (
                                    <button type="button" className="menu-item" disabled>
                                      {t("w_fr_menu_waits")}
                                    </button>
                                  ) : pendingFriends.in.has(member.userId) ? (
                                    <Link className="menu-item" href="/friends?tab=requests">
                                      {t("w_fr_answer")}
                                    </Link>
                                  ) : (
                                    <form action={requestFriendAction}>
                                      <input type="hidden" name="member" value={member.userId} />
                                      <input type="hidden" name="next" value={`/g/${slug}?at=members`} />
                                      <button className="menu-item" type="submit">
                                        {t("w_fr_add")}
                                      </button>
                                    </form>
                                  )}
                                </Menu>
                              </div>
                          )}

                          {/* Старосте — сведения о человеке: в середине строки было пусто. */}
                          {isAdmin && (
                            <div className="roster-facts small muted">
                              {state.filledIds.has(member.userId) && (
                                <>
                                  <span>
                                    {t("w_member_busy", {
                                      h: String(Math.round(((busyMinutes.get(member.userId) ?? 0) / 60) * 10) / 10).replace(
                                        ".",
                                        lang === "en" ? "." : ",",
                                      ),
                                    })}
                                  </span>
                                  <span>{originLabel(origins.get(member.userId))}</span>
                                </>
                              )}
                              {(attendanceStats.get(member.userId)?.total ?? 0) > 0 && (
                                <span>
                                  {t("w_member_attended", {
                                    n: attendanceStats.get(member.userId)!.attended,
                                    total: attendanceStats.get(member.userId)!.total,
                                  })}
                                </span>
                              )}
                            </div>
                          )}

                          {isAdmin && !self && (
                            <div className="roster-actions">
                              {!filled && (
                                <form action={remindFillAction.bind(null, slug)}>
                                  <input type="hidden" name="user_id" value={member.userId} />
                                  <button className="btn btn-sm" type="submit">
                                    {t("w_remind_one")}
                                  </button>
                                </form>
                              )}
                              {source !== "creator" && source !== "telegram" && (
                                <form action={setRoleAction.bind(null, slug)}>
                                  <input type="hidden" name="user_id" value={member.userId} />
                                  <input
                                    type="hidden"
                                    name="role"
                                    value={siteAdmin ? "member" : ROLE_ADMIN}
                                  />
                                  <button className="btn btn-sm btn-quiet" type="submit">
                                    {siteAdmin ? t("w_remove_admin") : t("w_make_admin")}
                                  </button>
                                </form>
                              )}
                              {source !== "creator" && source !== "telegram" && (
                                <form action={removeMemberAction.bind(null, slug)}>
                                  <input type="hidden" name="user_id" value={member.userId} />
                                  <ConfirmSubmit
                                    className="btn btn-sm btn-quiet btn-danger"
                                    confirm={t("w_remove_confirm", { name: displayName(member) })}
                                  >
                                    {t("w_remove_member")}
                                  </ConfirmSubmit>
                                </form>
                              )}
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </section>

                {/* ============ приглашение: код, ссылки, QR — справа ============ */}
                <section className="card split-side invite-card">
                  <h2>{t("w_invite_title")}</h2>
                  {/* Друзья — в одно нажатие: приглашение ждёт их согласия. Звать
                      некого — блок уходит вниз одной строкой и не занимает
                      место над кодом и ссылками. */}
                  {invitableFriends.length > 0 && <h3>{t("w_fr_call_title")}</h3>}
                  {invitableFriends.length > 0 && (
                    <form action={inviteFriendsAction} className="fr-call">
                      <input type="hidden" name="chat" value={chat.chatId} />
                      <input type="hidden" name="next" value={`/g/${slug}?at=members`} />
                      <ul className="fr-pick">
                        {invitableFriends.map((friend) => (
                          <li key={friend.userId}>
                            <label className="checkbox">
                              <input
                                type="checkbox"
                                name="friend"
                                value={friend.userId}
                                disabled={invitedIds.has(friend.userId)}
                              />
                              <span>
                                {displayName(friend)}
                                {invitedIds.has(friend.userId) && (
                                  <span className="small muted"> · {t("w_fr_invited")}</span>
                                )}
                              </span>
                            </label>
                          </li>
                        ))}
                      </ul>
                      <button className="btn btn-sm" type="submit">
                        {t("w_fr_call_btn")}
                      </button>
                    </form>
                  )}
                  <h3>{t("w_code_title")}</h3>
                  <div className="invite-code">
                    <b className="code">{formatCode(slug)}</b>
                    <CopyButton
                      value={formatCode(slug)}
                      label={t("w_copy")}
                      copiedLabel={t("w_copied")}
                      small
                    />
                    {isAdmin && (
                      <form action={changeCodeAction.bind(null, slug)}>
                        <ConfirmSubmit
                          className="btn btn-sm btn-quiet"
                          confirm={t("w_code_change_confirm")}
                        >
                          {t("w_code_change")}
                        </ConfirmSubmit>
                      </form>
                    )}
                  </div>
                  <p className="small muted">{t("w_code_hint")}</p>

                  <h3 style={{ marginTop: 16 }}>{t("w_invite")}</h3>
                  <p className="small muted">{t("w_invite_hint")}</p>
                  <div className="row invite-row">
                    <input type="text" readOnly value={inviteUrl} aria-label={t("w_invite")} />
                    <CopyButton value={inviteUrl} label={t("w_copy")} copiedLabel={t("w_copied")} />
                  </div>
                  {telegramInvite && (
                    <>
                      <p className="small muted" style={{ marginTop: 10 }}>
                        {t("w_invite_tg_hint")}
                      </p>
                      <div className="row invite-row">
                        <input type="text" readOnly value={telegramInvite} aria-label={t("w_invite_tg")} />
                        <CopyButton value={telegramInvite} label={t("w_copy")} copiedLabel={t("w_copied")} />
                      </div>
                    </>
                  )}

                  {/* QR — для аудитории: вывел на экран, все отсканировали камерой. */}
                  <div className="invite-qr">
                    <QrCode value={inviteUrl} label={t("w_qr_label", { title: chat.title })} />
                    <div className="invite-qr-text">
                      <b>{t("w_qr_title")}</b>
                      <p className="small muted">{t("w_qr_hint")}</p>
                      <Link className="btn btn-sm" href={`/g/${slug}/qr`}>
                        {t("w_qr_full")}
                      </Link>
                    </div>
                  </div>
                  {invitableFriends.length === 0 && (
                    <p className="small muted fr-call-none">
                      {friendList.length === 0 ? t("w_fr_call_no_friends") : t("w_fr_call_all_here")}{" "}
                      <Link href="/friends?tab=add">{t("w_fr_call_add")}</Link>
                    </p>
                  )}
                </section>
              </div>
              </>
            ),
            settings: (
              <>
              <HowToHint id="settings" lang={lang} />
              <div className="split">
                {/* ============ настройки ============ */}
                <section className="card split-main">
                  <h2>{t("w_settings")}</h2>
                  {!isAdmin ? (
                    <>
                      <p className="small muted">{t("w_settings_admin_only")}</p>
                      <ul className="settings-summary small">
                        <li>
                          {t("w_hours")}: {fmtMinutes(chat.dayStartMin)}–{fmtMinutes(chat.dayEndMin)}
                        </li>
                        <li>
                          {t("w_min_slot")}: {chat.minSlotMin} {t("w_minutes_short")}
                        </li>
                        <li>
                          {t("w_buffer")}: {chat.travelBufferMin}
                        </li>
                        <li>
                          {t("w_semester")}: {chat.semesterStart ?? "—"}
                        </li>
                      </ul>
                  </>
                ) : (
                  <>
                  <form action={saveSettingsAction.bind(null, slug)} className="settings-form">
                    {/* У каждого поля своя подпись: раньше у «до» её не было вовсе. */}
                    <fieldset className="field">
                      <legend className="label">{t("w_hours")}</legend>
                      <div className="row">
                        <div className="field">
                          <label htmlFor="day_start">{t("w_hours_from")}</label>
                          <input
                            id="day_start"
                            name="day_start"
                            type="time"
                            step={600}
                            defaultValue={fmtMinutes(chat.dayStartMin)}
                          />
                        </div>
                        <div className="field">
                          <label htmlFor="day_end">{t("w_hours_to")}</label>
                          <input
                            id="day_end"
                            name="day_end"
                            type="time"
                            step={600}
                            defaultValue={fmtMinutes(Math.min(chat.dayEndMin, 23 * 60 + 59))}
                          />
                        </div>
                      </div>
                    </fieldset>
                    <div className="row">
                      <div className="field">
                        <label htmlFor="min_slot">{t("w_min_slot")}</label>
                        <input
                          id="min_slot"
                          name="min_slot"
                          type="number"
                          min={15}
                          max={720}
                          defaultValue={chat.minSlotMin}
                        />
                      </div>
                      <div className="field">
                        <label htmlFor="buffer">{t("w_buffer")}</label>
                        <input
                          id="buffer"
                          name="buffer"
                          type="number"
                          min={0}
                          max={120}
                          defaultValue={chat.travelBufferMin}
                        />
                      </div>
                    </div>
                    <p className="small muted" style={{ marginTop: -6 }}>
                      {t("w_buffer_hint")}
                    </p>
                    <div className="field">
                      <label htmlFor="semester">{t("w_semester")}</label>
                      <input
                        id="semester"
                        name="semester"
                        type="date"
                        defaultValue={chat.semesterStart ?? ""}
                      />
                      <p className="small muted" style={{ marginTop: 5 }}>
                        {t("w_semester_hint")}
                      </p>
                    </div>
                    <div className="field">
                      <label htmlFor="lang-select">{t("w_lang")}</label>
                      <select id="lang-select" name="lang" defaultValue={chat.lang}>
                        {Object.entries(LANG_NAMES).map(([code, title]) => (
                          <option key={code} value={code}>
                            {title}
                          </option>
                        ))}
                      </select>
                    </div>
                    {/* Главное действие вкладки — ink, как «Сохранить» в аккаунте. */}
                    <button className="btn btn-primary" type="submit">
                      {t("w_save_settings")}
                    </button>
                  </form>

                  </>
                )}
              </section>

              {/* Редкие и заметные действия — справа, отдельно от формы. */}
              <div className="split-side split-stack">
                {isAdmin && (
                  <section className="card">
                    <h2>{t("w_semester_new_title")}</h2>
                    <p className="small muted">{t("w_semester_new_lead")}</p>
                    <form action={newSemesterAction.bind(null, slug)}>
                      <ConfirmSubmit className="btn" confirm={t("w_semester_new_confirm")}>
                        {t("w_semester_new_btn")}
                      </ConfirmSubmit>
                    </form>
                  </section>
                )}
                <section className="card">
                  <h2>{t("w_leave_title")}</h2>
                  <p className="small muted">{t("w_leave_lead")}</p>
                  <form action={leaveGroupFromPageAction.bind(null, slug)}>
                    <ConfirmSubmit
                      className="btn btn-quiet btn-danger"
                      confirm={t("w_leave_confirm", { title: chat.title })}
                    >
                      {t("w_leave")}
                    </ConfirmSubmit>
                  </form>
                </section>
              </div>
              </div>
              </>
            ),
          }}
        />
      </main>
      </AppShell>
    </>
  );
}

/** Какой тост показать после рассылки: «на сайте» объясняется, только если такие есть. */
function sentKey(tg: number, site: number) {
  if (tg === 0 && site === 0) return "w_sent_none";
  if (site === 0) return "w_sent_tg";
  return tg === 0 ? "w_sent_site" : "w_sent_both";
}
