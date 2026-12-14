/** Команда /meeting — создание встречи с опросом в чате. */

import "server-only";

import { computeAvailability, parityFromSemesterStart, topSlots } from "@/core/availability";
import { buildIcs } from "@/core/calendar";
import { reminderDelayS } from "@/core/metrics";
import { fmtInterval, fmtMinutes } from "@/core/intervals";
import { escapeHtml } from "@/core/textutils";
import { PAIR_PLAN, pairPartner } from "@/core/pairPlan";
import { nextOccurrence } from "@/core/recurrence";
import {
  type DateStr,
  addDays,
  chatTz,
  formatDM,
  todayIn,
  utcToZonedWall,
  zonedWallToUtc,
} from "@/core/timeutils";
import * as repo from "@/db/repo";
import { type Chat, type Meeting, type User, displayName } from "@/db/schema";
import { formatDay, t } from "@/i18n";
import { isGroupAdmin, isTelegramChat } from "@/lib/admin";
import { type Budget, UNLIMITED } from "@/lib/budget";
import { defaultTz, hasBot } from "@/lib/config";
import { meetingDurationMin, meetingEvent, normalizeDuration, whenTextFor } from "@/lib/group";
import { countReminderFailed, observeReminder } from "@/lib/metrics";
import {
  FORCE_REPLY,
  answerCallbackQuery,
  editMessageReplyMarkup,
  editMessageText,
  isGroup,
  keyboard,
  isPrivate,
  sendDocument,
  sendMessage,
  type InlineButton,
  type InlineKeyboardMarkup,
  type TgCallbackQuery,
  type TgMessage,
} from "../api";
import { extractMentionedUsers, mentionList, syncUser } from "../context";
import { groupPath, webAppButton } from "../site";

type TimeOption = { label: string; date: DateStr; start: number; end: number };

type MeetingDraft = {
  chatId: number;
  userId: number;
  lang: string;
  invitees: number[];
  step: "place" | "time" | "goal";
  promptId: number;
  place?: string;
  when?: string;
  whenDate?: DateStr;
  whenStartMin?: number;
  /** Конец выбранного окна: встреча не длиннее него. */
  whenEndMin?: number;
  options?: TimeOption[];
  at: number;
};

const DRAFT_TTL_MS = 15 * 60 * 1000;

function draftKey(chatId: number, userId: number): string {
  return `mtg:${chatId}:${userId}`;
}

function promptKey(chatId: number, messageId: number): string {
  return `mtgprompt:${chatId}:${messageId}`;
}

function changeKey(chatId: number, messageId: number): string {
  return `chg:${chatId}:${messageId}`;
}

async function saveDraft(draft: MeetingDraft): Promise<void> {
  await repo.setBotState(draftKey(draft.chatId, draft.userId), draft);
  await repo.setBotState(promptKey(draft.chatId, draft.promptId), { userId: draft.userId });
}

async function dropDraft(chatId: number, userId: number): Promise<void> {
  await repo.deleteBotState(draftKey(chatId, userId));
}

function dedup(ids: number[]): number[] {
  return [...new Set(ids)];
}

// --------------------------------------------------------------------------
// Мастер создания встречи
// --------------------------------------------------------------------------

export async function cmdMeeting(message: TgMessage): Promise<void> {
  const from = message.from;
  if (!from) return;

  if (!isGroup(message.chat)) {
    const chat = await repo.getChat(message.chat.id);
    await sendMessage({ chat_id: message.chat.id, text: t(chat?.lang ?? "ru", "only_group") });
    return;
  }

  const chat = await repo.upsertChat(message.chat.id, message.chat.title ?? "");
  const lang = chat.lang;
  await syncUser(from);
  await repo.addMembership(message.chat.id, from.id);

  const { found: mentioned } = await extractMentionedUsers(message);
  const invitees = mentioned.length
    ? dedup([from.id, ...mentioned.map((user) => user.userId)])
    : (await repo.chatMembers(message.chat.id)).map((member) => member.userId);

  if (invitees.length === 0) {
    await sendMessage({ chat_id: message.chat.id, text: t(lang, "avail_no_members") });
    return;
  }

  const prompt = await sendMessage({
    chat_id: message.chat.id,
    text: t(lang, "meeting_step1"),
    parse_mode: "HTML",
    reply_markup: FORCE_REPLY,
  });

  await saveDraft({
    chatId: message.chat.id,
    userId: from.id,
    lang,
    invitees,
    step: "place",
    promptId: prompt.message_id,
    at: Date.now(),
  });
}

/** Кнопки с топ-5 общих окон приглашённых + ручной ввод. */
async function timeKeyboard(
  draft: MeetingDraft,
): Promise<{ options: TimeOption[]; markup: InlineKeyboardMarkup | null }> {
  const chat = await repo.getChat(draft.chatId);
  if (!chat) return { options: [], markup: null };

  const byId = await repo.usersByIds(draft.invitees);
  const people = await repo.buildPersonSchedules([...byId.values()]);
  if (!people.some((person) => person.hasData)) return { options: [], markup: null };

  const result = computeAvailability(people, todayIn(chatTz(chat)), {
    daysAhead: 7,
    dayStart: chat.dayStartMin,
    dayEnd: chat.dayEndMin,
    minSlot: chat.minSlotMin,
    parityOf: chat.semesterStart ? parityFromSemesterStart(chat.semesterStart) : null,
    bufferMin: chat.travelBufferMin,
  });

  const slots = topSlots(result, 5);
  if (slots.length === 0) return { options: [], markup: null };

  // На кнопке — время самой встречи (начало окна + длительность группы), а не
  // всё окно: «08:00–22:00» читалось как «встреча на весь день».
  const usual = normalizeDuration(chat.minSlotMin, 60);
  const options: TimeOption[] = slots.map((slot) => ({
    label: `${formatDay(draft.lang, slot.day)} · ${fmtInterval([slot.interval[0], slot.interval[0] + Math.min(usual, slot.interval[1] - slot.interval[0])])}`,
    date: slot.day,
    start: slot.interval[0],
    end: slot.interval[1],
  }));

  const rows = options.map((option, index) => [
    { text: option.label, callback_data: `mtg:slot:${index}` },
  ]);
  rows.push([{ text: t(draft.lang, "btn_manual_time"), callback_data: "mtg:manual" }]);
  return { options, markup: keyboard(rows) };
}

/** Ответ организатора на ForceReply-подсказку. Возвращает true, если сообщение съедено. */
export async function onDraftReply(message: TgMessage): Promise<boolean> {
  const from = message.from;
  const replyTo = message.reply_to_message;
  if (!from || !replyTo) return false;

  const owner = await repo.getBotState<{ userId: number }>(
    promptKey(message.chat.id, replyTo.message_id),
  );
  if (!owner || owner.userId !== from.id) return false;

  const draft = await repo.getBotState<MeetingDraft>(draftKey(message.chat.id, from.id));
  await repo.deleteBotState(promptKey(message.chat.id, replyTo.message_id));
  if (!draft) return false;
  if (Date.now() - draft.at > DRAFT_TTL_MS) {
    await dropDraft(message.chat.id, from.id);
    await sendMessage({ chat_id: message.chat.id, text: t(draft.lang, "meeting_timeout") });
    return true;
  }

  const text = (message.text ?? "").trim();

  if (draft.step === "place") {
    draft.place = text.slice(0, 200);
    const { options, markup } = await timeKeyboard(draft);
    const prompt = markup
      ? await sendMessage({
          chat_id: draft.chatId,
          text: t(draft.lang, "meeting_step2"),
          parse_mode: "HTML",
          reply_markup: markup,
        })
      : await sendMessage({
          chat_id: draft.chatId,
          text: `${t(draft.lang, "meeting_no_windows")}\n\n${t(draft.lang, "meeting_step2_manual")}`,
          parse_mode: "HTML",
          reply_markup: FORCE_REPLY,
        });
    draft.options = options;
    draft.step = "time";
    draft.promptId = prompt.message_id;
    await saveDraft(draft);
    return true;
  }

  if (draft.step === "time") {
    draft.when = text.slice(0, 200);
    const prompt = await sendMessage({
      chat_id: draft.chatId,
      text: t(draft.lang, "meeting_step3"),
      parse_mode: "HTML",
      reply_markup: FORCE_REPLY,
    });
    draft.step = "goal";
    draft.promptId = prompt.message_id;
    await saveDraft(draft);
    return true;
  }

  // step === "goal"
  await finishMeeting(draft, text.slice(0, 500));
  return true;
}

export async function onTimeButton(query: TgCallbackQuery): Promise<void> {
  const message = query.message;
  if (!message) return;

  const draft = await repo.getBotState<MeetingDraft>(draftKey(message.chat.id, query.from.id));
  if (!draft) {
    // Кнопки видит весь чат, но мастер принадлежит одному человеку.
    const chat = await repo.getChat(message.chat.id);
    await answerCallbackQuery({
      callback_query_id: query.id,
      text: t(chat?.lang ?? "ru", "meeting_not_yours"),
      show_alert: true,
    });
    return;
  }

  await answerCallbackQuery({ callback_query_id: query.id });

  if (query.data === "mtg:manual") {
    await editMessageReplyMarkup({
      chat_id: message.chat.id,
      message_id: message.message_id,
    });
    const prompt = await sendMessage({
      chat_id: draft.chatId,
      text: t(draft.lang, "meeting_step2_manual"),
      parse_mode: "HTML",
      reply_markup: FORCE_REPLY,
    });
    draft.step = "time";
    draft.promptId = prompt.message_id;
    await saveDraft(draft);
    return;
  }

  const index = Number((query.data ?? "").split(":").pop());
  const options = draft.options ?? [];
  if (!Number.isInteger(index) || index >= options.length) return;
  const chosen = options[index];

  draft.when = chosen.label;
  draft.whenDate = chosen.date;
  draft.whenStartMin = chosen.start;
  draft.whenEndMin = chosen.end;

  await editMessageText({
    chat_id: message.chat.id,
    message_id: message.message_id,
    text: `🕒 ${escapeHtml(chosen.label)}`,
    parse_mode: "HTML",
  });
  const prompt = await sendMessage({
    chat_id: draft.chatId,
    text: t(draft.lang, "meeting_step3"),
    parse_mode: "HTML",
    reply_markup: FORCE_REPLY,
  });
  draft.step = "goal";
  draft.promptId = prompt.message_id;
  await saveDraft(draft);
}

async function finishMeeting(draft: MeetingDraft, goal: string): Promise<void> {
  const chat = await repo.getChat(draft.chatId);
  // Точное время начала известно, только если организатор выбрал окно кнопкой:
  // разбирать произвольную фразу в дату — значит поставить напоминание не туда.
  const whenStart =
    chat && draft.whenDate && draft.whenStartMin !== undefined
      ? zonedWallToUtc(draft.whenDate, draft.whenStartMin, chatTz(chat))
      : null;
  // Бот предлагает свободные окна целиком («14:00–18:00»), а не время встречи.
  // Встреча длится столько, сколько сайт предлагает по умолчанию, — но не
  // дольше самого окна.
  const usual = normalizeDuration(chat?.minSlotMin, 60);
  const windowMin = draft.whenEndMin !== undefined && draft.whenStartMin !== undefined
    ? draft.whenEndMin - draft.whenStartMin
    : usual;
  const durationMin = whenStart ? Math.min(usual, windowMin) : null;

  const meeting = await repo.createMeeting({
    chatId: draft.chatId,
    initiatorId: draft.userId,
    place: draft.place ?? "",
    whenText: draft.when ?? "",
    goal,
    invitees: draft.invitees,
    whenStart,
    durationMin,
  });

  const card = await renderCard(meeting.id, draft.lang);
  const sent = await sendMessage({
    chat_id: draft.chatId,
    text: card.text,
    parse_mode: "HTML",
    reply_markup: card.markup,
    link_preview_options: { is_disabled: true },
  });

  await repo.updateMeeting(meeting.id, { chatMessageId: sent.message_id });
  await dropDraft(draft.chatId, draft.userId);
}

// --------------------------------------------------------------------------
// Карточка встречи и голосование
// --------------------------------------------------------------------------

export async function renderCard(
  meetingId: number,
  lang: string,
): Promise<{ text: string; markup: InlineKeyboardMarkup }> {
  const meeting = await repo.getMeeting(meetingId);
  if (!meeting) return { text: t(lang, "error_generic"), markup: keyboard([]) };
  const pair = meeting.withUser !== null;

  const inviteeIds = repo.inviteeIds(meeting);
  const byId = await repo.usersByIds(inviteeIds);
  const responses = await repo.meetingResponsesFor(meetingId);
  const ordered = inviteeIds
    .filter((id) => byId.has(id))
    .map((id) => byId.get(id)!);

  const place = escapeHtml(meeting.place) || "—";
  // Для серии текст времени хранит только первую дату — дописываем повтор.
  const repeat = meeting.repeatUntil
    ? ` · ${t(lang, "repeat_suffix", { until: formatDM(meeting.repeatUntil as DateStr) })}`
    : "";
  const when = (escapeHtml(whenTextFor(meeting, lang)) || "—") + repeat;
  const goal = escapeHtml(meeting.goal) || "—";

  if (meeting.status === "cancelled") {
    return {
      text: t(lang, "meeting_cancelled_card", { place, when, goal }),
      markup: keyboard([]),
    };
  }

  // Пустые цель и место — без строк «🎯 —» и «📍 —»: приглашение не выглядит недозаполненным.
  let text = t(lang, pair ? "meeting_card_pair" : "meeting_card", { place, when, goal, invitees: mentionList(ordered) })
    .replace(/^(?:🎯|📍) —\n/gm, "");

  const buckets: Record<string, User[]> = { yes: [], maybe: [], no: [], change: [] };
  const comments: string[] = [];
  for (const response of responses) {
    const user = byId.get(response.userId);
    if (user && response.answer in buckets) buckets[response.answer].push(user);
    if (response.comment && user) {
      comments.push(`• ${escapeHtml(user.fullName || String(user.userId))}: ${escapeHtml(response.comment)}`);
    }
  }

  text += t(lang, "meeting_votes", {
    yes: buckets.yes.length,
    yes_names: mentionList(buckets.yes),
    maybe: buckets.maybe.length,
    maybe_names: mentionList(buckets.maybe),
    no: buckets.no.length,
    no_names: mentionList(buckets.no),
    change: buckets.change.length,
    change_names: mentionList(buckets.change),
  });
  if (comments.length) {
    text += t(lang, "changes_block", { items: comments.slice(0, 10).join("\n") });
  }

  const rows: InlineButton[][] = [
    [
      { text: `${t(lang, "btn_yes")} ${buckets.yes.length}`, callback_data: `vote:${meetingId}:yes` },
      {
        text: `${t(lang, "btn_no_answer")} ${buckets.no.length}`,
        callback_data: `vote:${meetingId}:no`,
      },
    ],
    [
      { text: `${t(lang, "btn_maybe")} ${buckets.maybe.length}`, callback_data: `vote:${meetingId}:maybe` },
      { text: t(lang, "btn_change"), callback_data: `vote:${meetingId}:change` },
    ],
  ];
  const extra = [];
  if (meeting.whenStart) {
    extra.push({ text: t(lang, "btn_ics"), callback_data: `card:ics:${meetingId}` });
  }
  extra.push({ text: t(lang, "btn_cancel_meeting"), callback_data: `card:cancel:${meetingId}` });
  rows.push(extra);
  // Встреча вдвоём: карточка лежит у друга — кнопка ведёт к карточке того, кто позвал.
  const open = pair ? webAppButton(t(lang, "btn_open_friend"), `/friends/${meeting.initiatorId}`) : null;
  if (open) rows.push([open]);

  return { text, markup: keyboard(rows) };
}

/** Язык карточки: у группы — язык группы, у встречи вдвоём — того, у кого она лежит (друга). */
export async function cardLang(meeting: Meeting): Promise<string> {
  if (meeting.chatId !== null) return (await repo.getChat(meeting.chatId))?.lang ?? "ru";
  const owner = meeting.withUser !== null ? await repo.getUser(meeting.withUser) : null;
  return owner?.lang || "ru";
}

/**
 * Перерисовать общую карточку встречи там, где она лежит: в чате группы или
 * (встреча вдвоём) в личке друга. `except` — сообщение, которое только что
 * перерисовали на месте нажатия: дважды одно и то же не правим.
 */
export async function refreshCard(meeting: Meeting, except?: { chatId: number; messageId: number }): Promise<void> {
  const where = meeting.chatId ?? meeting.withUser;
  if (!meeting.chatMessageId || where === null || !hasBot()) return;
  if (except && except.chatId === where && except.messageId === meeting.chatMessageId) return;
  const card = await renderCard(meeting.id, await cardLang(meeting));
  await editMessageText({
    chat_id: where,
    message_id: meeting.chatMessageId,
    text: card.text,
    parse_mode: "HTML",
    reply_markup: card.markup,
    link_preview_options: { is_disabled: true },
  });
}

const VOTE_ANSWERS: ReadonlySet<string | undefined> = new Set(["yes", "maybe", "no", "change"]);

export async function onVote(query: TgCallbackQuery): Promise<void> {
  const message = query.message;
  if (!message || !query.data) return;
  const [, rawId, answer] = query.data.split(":");
  const meetingId = Number(rawId);
  // Кнопки карточки дают только эти ответы; другое значение подставлено руками.
  if (!VOTE_ANSWERS.has(answer)) {
    await answerCallbackQuery({ callback_query_id: query.id });
    return;
  }

  const meeting = await repo.getMeeting(meetingId);
  if (!meeting) {
    await answerCallbackQuery({ callback_query_id: query.id });
    return;
  }
  // Встреча вдвоём — без группы: язык того, кто нажал (карточка у него в личке).
  const chat = meeting.chatId !== null ? await repo.getChat(meeting.chatId) : null;
  const lang = chat?.lang ?? (await repo.getUser(query.from.id))?.lang ?? "ru";

  if (!repo.inviteeIds(meeting).includes(query.from.id)) {
    await answerCallbackQuery({
      callback_query_id: query.id,
      text: t(lang, "vote_not_invited"),
      show_alert: true,
    });
    return;
  }

  if (meeting.status !== "open") {
    await answerCallbackQuery({ callback_query_id: query.id, text: t(lang, "meeting_cancel_done") });
    return;
  }

  await syncUser(query.from);
  await repo.setResponse({ meetingId, userId: query.from.id, answer });
  await repo.markMeetingNoticesRead(meetingId, query.from.id);

  await answerCallbackQuery({
    callback_query_id: query.id,
    text: t(lang, "vote_registered", { answer: t(lang, `answer_${answer}`) }),
  });

  const card = await renderCard(meetingId, lang);
  await editMessageText({
    chat_id: message.chat.id,
    message_id: message.message_id,
    text: card.text,
    parse_mode: "HTML",
    reply_markup: card.markup,
    link_preview_options: { is_disabled: true },
  });

  // Голос из личной копии карточки: общая карточка (в чате группы или в
  // личке друга) тоже должна его показать.
  const fromPrivate = isPrivate(message.chat);
  await refreshCard(meeting, { chatId: message.chat.id, messageId: message.message_id });

  // Организатору — короткий ответ в личку. Импорт ленивый: lib/notify сам импортирует этот модуль.
  if ((answer === "yes" || answer === "maybe" || answer === "no") && query.from.id !== meeting.initiatorId) {
    const { notifyOrganizerAnswer } = await import("@/lib/notify");
    const voter = (await repo.getUser(query.from.id))!;
    await notifyOrganizerAnswer(chat, meeting, voter, answer);
  }

  if (answer === "change") {
    const name = escapeHtml(
      [query.from.first_name, query.from.last_name].filter(Boolean).join(" ") || "",
    );
    // Подсказку «что изменить» задаём там же, где нажали кнопку: в личке
    // упоминание не нужно, а в группе с сайта (без Telegram-чата) писать
    // в meeting.chatId вообще некуда.
    const prompt = await sendMessage({
      chat_id: message.chat.id,
      text: fromPrivate
        ? t(lang, "change_ask")
        : `<a href="tg://user?id=${query.from.id}">${name}</a>, ${t(lang, "change_ask")}`,
      parse_mode: "HTML",
      reply_markup: FORCE_REPLY,
    });
    await repo.setBotState(changeKey(message.chat.id, prompt.message_id), {
      meetingId,
      userId: query.from.id,
    });
  }
}

/** Приглашённый, участник группы встречи или один из двоих у встречи вдвоём. */
async function mayGetMeetingFile(meeting: Meeting, userId: number): Promise<boolean> {
  if (repo.inviteeIds(meeting).includes(userId)) return true;
  if (meeting.withUser !== null) return userId === meeting.initiatorId || userId === meeting.withUser;
  return meeting.chatId !== null && (await repo.isMember(meeting.chatId, userId));
}

/** Кнопки карточки: выгрузить .ics и отменить встречу. */
export async function onCardButton(query: TgCallbackQuery): Promise<void> {
  const message = query.message;
  if (!message || !query.data) return;
  const [, action, rawId] = query.data.split(":");
  const meetingId = Number(rawId);

  const meeting = await repo.getMeeting(meetingId);
  if (!meeting) {
    await answerCallbackQuery({ callback_query_id: query.id });
    return;
  }
  const chat = meeting.chatId !== null ? await repo.getChat(meeting.chatId) : null;
  const lang = chat?.lang ?? (await repo.getUser(query.from.id))?.lang ?? "ru";

  if (action === "cancel") {
    // Встречу вдвоём отменяет тот, кто её назначил; отказаться другу — «Не смогу».
    if (query.from.id !== meeting.initiatorId && !(chat && (await isGroupAdmin(chat, query.from.id)))) {
      await answerCallbackQuery({
        callback_query_id: query.id,
        text: t(lang, chat ? "cancel_only_initiator" : "cancel_only_pair"),
        show_alert: true,
      });
      return;
    }
    await repo.updateMeeting(meetingId, { status: "cancelled" });
    await repo.closeMeetingNotices(meetingId);
    await answerCallbackQuery({
      callback_query_id: query.id,
      text: t(lang, "meeting_cancel_done"),
    });
    const card = await renderCard(meetingId, lang);
    await editMessageText({
      chat_id: message.chat.id,
      message_id: message.message_id,
      text: card.text,
      parse_mode: "HTML",
      reply_markup: card.markup,
      link_preview_options: { is_disabled: true },
    });
    // Отменили из личной копии карточки — общая карточка тоже должна
    // показать отмену, иначе в ней остаются кнопки голосования.
    await refreshCard({ ...meeting, status: "cancelled" }, { chatId: message.chat.id, messageId: message.message_id });
    return;
  }

  // Номер встречи в кнопке подставить может кто угодно: файл (цель, место,
  // время) — только своим. Чужому — тот же ответ, что на несуществующую встречу.
  if (!(await mayGetMeetingFile(meeting, query.from.id))) {
    await answerCallbackQuery({ callback_query_id: query.id });
    return;
  }

  await answerCallbackQuery({ callback_query_id: query.id });
  if (!meeting.whenStart) return;

  await sendDocument({
    chat_id: message.chat.id,
    filename: `qairu-meeting-${meetingId}.ics`,
    mime: "text/calendar",
    content: buildIcs(
      meetingEvent({ ...meeting, whenStart: meeting.whenStart }, chat ? chatTz(chat) : defaultTz(), {
        summary: meeting.goal || t(lang, "ics_default_summary"),
        description: meeting.goal,
      }),
    ),
    caption: t(lang, "ics_caption"),
  });
}

/** Ответ на «предложить изменения» — дописываем комментарий в карточку. */
export async function onChangeReply(message: TgMessage): Promise<boolean> {
  const from = message.from;
  const replyTo = message.reply_to_message;
  if (!from || !replyTo) return false;

  const key = changeKey(message.chat.id, replyTo.message_id);
  const entry = await repo.getBotState<{ meetingId: number; userId: number }>(key);
  if (!entry) return false;
  if (entry.userId !== from.id) return false;

  const meeting = await repo.getMeeting(entry.meetingId);
  await repo.deleteBotState(key);
  if (!meeting) return true;

  const chat = meeting.chatId !== null ? await repo.getChat(meeting.chatId) : null;
  const lang = chat?.lang ?? (await repo.getUser(from.id))?.lang ?? "ru";
  await repo.setResponse({
    meetingId: entry.meetingId,
    userId: from.id,
    answer: "change",
    comment: (message.text ?? "").trim().slice(0, 300),
  });

  await refreshCard(meeting);
  // В группе с её удалённым чатом писать организатору незачем; встреча вдвоём — всегда.
  if (chat || meeting.withUser !== null) {
    // Организатор получает предложение лично: в большом чате карточку легко пропустить.
    // Импорт ленивый: lib/notify сам импортирует этот модуль ради renderCard.
    const { notifyChangeProposal } = await import("@/lib/notify");
    const voter = (await repo.getUser(from.id)) ?? {
      userId: from.id,
      fullName: from.first_name ?? "",
      username: from.username ?? null,
    };
    await notifyChangeProposal(chat, meeting, voter, (message.text ?? "").trim().slice(0, 300));
  }

  await sendMessage({ chat_id: message.chat.id, text: t(lang, "change_saved") });
  return true;
}

// --------------------------------------------------------------------------
// Напоминания
// --------------------------------------------------------------------------

/** Что сделал проход напоминаний — для консоли владельца и журнала прогона. */
export type ReminderTally = {
  /** Сколько напоминаний было к отправке. */
  due: number;
  /** Сколько отложено на следующий прогон: кончился бюджет времени. */
  deferred?: number;
};

/**
 * Разослать напоминания о встречах, до которых осталось меньше reminder_min.
 *
 * У python-telegram-bot это делала JobQueue внутри живого процесса. На Vercel
 * процесса нет, поэтому задачу выполняет cron. Прогоны могут идти одновременно
 * (внешний пингер, GitHub Actions, cron Vercel), поэтому каждое напоминание
 * сначала «забирается» атомарной отметкой (`claimReminder`,
 * `claimRecurringReminder`), и рассылает только тот прогон, который её получил.
 * Отметка ставится до отправки: повторное напоминание хуже пропущенного.
 *
 * `budget` — бюджет времени прогона: новую встречу берём, пока он не кончился,
 * начатую рассылку доводим до конца запаса. Не взятые встречи остаются
 * неотмеченными и достаются следующему прогону. Возвращает, сколько дошло.
 */
export async function sendDueReminders(
  now = new Date(),
  tally?: ReminderTally,
  budget: Budget = UNLIMITED,
): Promise<number> {
  // «Сейчас» в момент отметки: `now` — начало прогона, а до отметки может пройти бюджет.
  const startedAt = Date.now();
  const current = () => new Date(now.getTime() + (Date.now() - startedAt));

  // `start` — начало встречи или повтора: от него считается, насколько напоминание опоздало.
  // `chat` — null у встречи вдвоём: группы нет, напоминаем обоим в личку за PAIR_PLAN.reminderMin.
  type Due = {
    meeting: Meeting;
    chat: Chat | null;
    minutes: number;
    when: string;
    start: Date;
    claim: () => Promise<boolean>;
  };
  const due: Due[] = (await repo.meetingsDueForReminder(now)).map(({ meeting, chat }) => ({
    meeting,
    chat,
    minutes: chat.reminderMin,
    when: meeting.whenText,
    start: meeting.whenStart!,
    claim: () => repo.claimReminder(meeting.id, current()),
  }));
  for (const meeting of await repo.pairMeetingsDueForReminder(now, PAIR_PLAN.reminderMin)) {
    due.push({
      meeting,
      chat: null,
      minutes: PAIR_PLAN.reminderMin,
      when: "",
      start: meeting.whenStart!,
      claim: () => repo.claimReminder(meeting.id, current()),
    });
  }

  // Серии: напоминаем перед ближайшим повтором, если до него осталось не больше
  // порога группы и о нём ещё не напоминали.
  // День назад по UTC — с запасом на пояса: в последний день серии она ещё живая.
  for (const { meeting, chat } of await repo.recurringReminderCandidates(addDays(todayIn("UTC"), -1))) {
    const tz = chatTz(chat);
    const next = nextOccurrence(meeting.whenStart!, meeting.repeatUntil as DateStr, tz, now);
    if (!next || next.getTime() - now.getTime() > chat.reminderMin * 60_000) continue;
    if (meeting.remindedStart && meeting.remindedStart.getTime() === next.getTime()) continue;
    const wall = utcToZonedWall(next, tz);
    due.push({
      meeting,
      chat,
      minutes: chat.reminderMin,
      when: `${formatDay(chat.lang, wall.day)} · ${fmtMinutes(wall.minutes)}`,
      start: next,
      // Отмечаем именно этот повтор: следующий получит своё напоминание.
      claim: async () => next > current() && repo.claimRecurringReminder(meeting.id, next),
    });
  }
  // Серии вдвоём — так же, в поясе по умолчанию.
  for (const meeting of await repo.pairRecurringCandidates(addDays(todayIn("UTC"), -1))) {
    const next = nextOccurrence(meeting.whenStart!, meeting.repeatUntil as DateStr, defaultTz(), now);
    if (!next || next.getTime() - now.getTime() > PAIR_PLAN.reminderMin * 60_000) continue;
    if (meeting.remindedStart && meeting.remindedStart.getTime() === next.getTime()) continue;
    due.push({
      meeting,
      chat: null,
      minutes: PAIR_PLAN.reminderMin,
      when: "",
      start: next,
      claim: async () => next > current() && repo.claimRecurringReminder(meeting.id, next),
    });
  }

  let sent = 0;
  if (tally) tally.due = due.length;
  // Для «Качества» в консоли: через сколько после срока напоминание ушло (по
  // первой доставке) — или что не дошло никому. Только числа, без встреч и людей.
  const noteDelivery = (meeting: Meeting, minutes: number, start: Date) =>
    observeReminder(reminderDelayS(start, minutes, meeting.createdAt, current()));

  for (const [index, { meeting, chat, minutes, when, start, claim }] of due.entries()) {
    if (!budget.canStart()) {
      if (tally) tally.deferred = due.length - index;
      break;
    }
    // Другой прогон уже забрал это напоминание — он и шлёт.
    if (!(await claim())) continue;

    const responses = await repo.meetingResponsesFor(meeting.id);
    const saidYes = responses.filter((row) => row.answer === "yes").map((row) => row.userId);
    const targetIds = saidYes.length ? saidYes : repo.inviteeIds(meeting);
    const byId = await repo.usersByIds(targetIds);
    const ordered = targetIds.filter((id) => byId.has(id)).map((id) => byId.get(id)!);

    // Встреча вдвоём: каждому — с кем встреча и время на его языке.
    if (chat === null) {
      const people = await repo.usersByIds(repo.inviteeIds(meeting));
      let reached = 0;
      let attempts = 0;
      for (const user of ordered) {
        if (!budget.canContinue()) break;
        if (user.isWeb || user.userId <= 0) continue;
        const partnerId = pairPartner(meeting, user.userId);
        const partner = partnerId !== null ? people.get(partnerId) : undefined;
        const lang = user.lang || "ru";
        const wall = utcToZonedWall(start, defaultTz());
        const button = partnerId !== null ? webAppButton(t(lang, "btn_open_friend"), `/friends/${partnerId}`) : null;
        attempts += 1;
        try {
          await sendMessage({
            chat_id: user.userId,
            text: t(lang, "meeting_reminder_pair", {
              minutes,
              name: escapeHtml(partner ? displayName(partner) : "—"),
              when: `${formatDay(lang, wall.day)} · ${fmtInterval([wall.minutes, wall.minutes + meetingDurationMin(meeting, defaultTz())])}`,
              place: escapeHtml(meeting.place) || "—",
              goal: escapeHtml(meeting.goal) || "—",
            }),
            parse_mode: "HTML",
            reply_markup: button ? keyboard([[button]]) : undefined,
          });
          if (reached === 0) noteDelivery(meeting, minutes, start);
          reached += 1;
        } catch {
          // Человек не запускал бота или заблокировал его.
        }
      }
      if (reached > 0) sent += 1;
      else if (attempts > 0) countReminderFailed();
      continue;
    }

    // Группа с сайта: общего чата нет — напоминаем каждому лично.
    if (!isTelegramChat(chat)) {
      let reached = 0;
      let attempts = 0;
      for (const user of ordered) {
        if (!budget.canContinue()) break;
        if (user.isWeb || user.userId <= 0) continue;
        const lang = user.lang || chat.lang;
        const button = chat.slug ? webAppButton(t(lang, "btn_open_group_site"), groupPath(chat)) : null;
        attempts += 1;
        try {
          await sendMessage({
            chat_id: user.userId,
            text: t(lang, "meeting_reminder_dm", {
              minutes,
              chat: escapeHtml(chat.title) || "—",
              place: escapeHtml(meeting.place) || "—",
              when: escapeHtml(when) || "—",
              goal: escapeHtml(meeting.goal) || "—",
            }),
            parse_mode: "HTML",
            reply_markup: button ? keyboard([[button]]) : undefined,
          });
          if (reached === 0) noteDelivery(meeting, minutes, start);
          reached += 1;
        } catch {
          // Человек не запускал бота или заблокировал его.
        }
      }
      if (reached > 0) sent += 1;
      else if (attempts > 0) countReminderFailed();
      continue;
    }

    try {
      await sendMessage({
        chat_id: chat.chatId,
        text: t(chat.lang, "meeting_reminder", {
          minutes,
          when: escapeHtml(when) || "—",
          place: escapeHtml(meeting.place) || "—",
          goal: escapeHtml(meeting.goal) || "—",
          names: mentionList(ordered),
        }),
        parse_mode: "HTML",
      });
      noteDelivery(meeting, minutes, start);
      sent += 1;
    } catch {
      // Чат мог быть удалён или бота выгнали — молча пропускаем (в консоли — «не дошло»).
      countReminderFailed();
    }
  }
  return sent;
}
