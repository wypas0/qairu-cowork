import type { Page } from "@playwright/test";

import { expect, expectCalmAfterEntrance, running, state, test } from "./fixtures";

const group = () => `/g/${state().slug}`;

/** Дождаться, пока доиграет движение: координаты клеток для мыши — после сдвига новой недели. */
function settle(page: Page): Promise<unknown> {
  return page.evaluate(() =>
    Promise.allSettled(
      document
        .getAnimations()
        .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity)
        .map((animation) => animation.finished),
    ),
  );
}

test.describe("доска группы", () => {
  test("оживает: вкладки переключаются, подсказка у клетки — таблица «Свободны | Заняты»", async ({ page }) => {
    await page.goto(group());
    await expect(page.getByRole("heading", { name: "ИС-21", level: 1 })).toBeVisible();

    await page.getByRole("tab", { name: /Встречи/ }).click();
    await expect(page.locator("article.meeting", { hasText: "Созвон по проекту" })).toBeVisible();
    await page.getByRole("tab", { name: /Время/ }).click();

    await page.locator("table.week.periods td.cell").nth(20).hover();
    const tooltip = page.locator(".cell-tooltip");
    await expect(tooltip).toBeVisible();
    await expect(tooltip.locator(".who-table")).toContainText("Свободны");
    await expect(tooltip.locator(".who-table")).toContainText("Заняты");
  });

  test("протяжка мышью по дню ставит время в форму встречи", async ({ page }) => {
    await page.goto(group());
    // Следующая неделя целиком в будущем — день для протяжки есть всегда.
    // Ждём сам ответ с данными новой недели: aria-busy="false" верно и до
    // того, как запрос ушёл (он уходит после паузы), — тест протягивал по
    // старой сетке, и она перерисовывалась прямо под мышью.
    const loaded = page.waitForResponse((response) => /\/api\/g\/[^/]+\/state\?.*week=1/.test(response.url()));
    await page.getByRole("button", { name: "Следующая неделя" }).click();
    await expect(page.getByRole("button", { name: "Эта неделя" })).toBeVisible();
    await loaded;
    await expect(page.locator(".heatmap")).toHaveAttribute("aria-busy", "false");
    await settle(page);

    const rows = page.locator("table.week.periods tbody tr:not(.break-row)");
    // Карта теперь под полосой подбора и «Лучшим временем» — прокручиваем к ней: мышь ходит по экрану.
    await rows.nth(2).scrollIntoViewIfNeeded();
    const from = (await rows.nth(0).locator("td.cell").nth(3).boundingBox())!;
    const to = (await rows.nth(2).locator("td.cell").nth(3).boundingBox())!;
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 });
    await page.mouse.up();

    // Форма встречи открылась во вкладке «Встречи» с выбранным временем,
    // а окно клетки по щелчку следом не всплыло.
    await expect(page.locator("#when-text")).toHaveValue(/·\s\d{2}:\d{2}–\d{2}:\d{2}/);
    await expect(page.locator(".cell-popover")).toHaveCount(0);
  });

  test("перерыв — сплошная полоса; нажатие в столбце дня назначает встречу на перерыв", async ({ page }) => {
    await page.goto(group());
    const loaded = page.waitForResponse((response) => /\/api\/g\/[^/]+\/state\?.*week=1/.test(response.url()));
    await page.getByRole("button", { name: "Следующая неделя" }).click();
    await loaded;
    await expect(page.locator(".heatmap")).toHaveAttribute("aria-busy", "false");
    await settle(page);

    // Встреч на перерыве нет — ряд одной ячейкой через всю неделю.
    const strip = page.locator("table.week.periods tr.pause-row").first().locator("td");
    await expect(strip).toHaveCount(1);
    await expect(strip).toHaveText("Перерыв 20 мин");

    await strip.scrollIntoViewIfNeeded();
    const thursday = (await page.locator("table.week.periods thead th").nth(4).boundingBox())!;
    const box = (await strip.boundingBox())!;
    await page.mouse.click(thursday.x + thursday.width / 2, box.y + box.height / 2);
    const popover = page.locator(".cell-popover");
    await expect(popover).toContainText("10:50–11:10");
    await popover.getByRole("button", { name: "Назначить" }).click();
    await expect(page.locator("#when-text")).toHaveValue(/четверг.*10:50–11:10/);

    // Продлили встречу в поле, не трогая день, — точное время пересчиталось,
    // встреча останется на карте, а не уйдёт простым текстом.
    const when = page.locator("#when-text");
    await when.fill((await when.inputValue()).replace("11:10", "13:00"));
    await expect(page.locator('input[name="when"]')).toHaveValue(/T10:50\|130$/);
    await when.fill("в четверг после пар");
    await expect(page.locator('input[name="when"]')).toHaveValue("в четверг после пар");
  });

  test("наведение на имя подсвечивает, когда человек свободен", async ({ page }) => {
    await page.goto(group());
    await page.locator('.who-avatars [data-person="Ерлан"]').hover();
    await expect(page.locator("table.week.periods.spotting")).toBeVisible();
    // По вторникам и четвергам Ерлан занят с 12 до 15 — эти клетки гаснут.
    await expect(page.locator("td.cell.spot-off").first()).toBeVisible();
  });

  test("свёрнутая панель и закрытое «Лучшее время» запоминаются", async ({ page }) => {
    await page.goto(group());
    const shell = page.locator(".shell");
    await page.getByRole("button", { name: "Свернуть панель" }).click();
    await expect(shell).toHaveClass(/sidebar-closed/);
    await page.getByRole("button", { name: "Скрыть «Лучшее время»" }).click();
    await expect(page.locator(".best-collapsed")).toBeVisible();

    // Мышь на свёрнутой полосе раскрывает панель поверх доски — доска не
    // сдвигается; ушла с полосы — панель снова свёрнута.
    await page.mouse.move(700, 400);
    const boardX = (await page.locator(".shell-main").boundingBox())!.x;
    await page.locator("#sidebar").hover();
    await expect(shell).toHaveClass(/sidebar-peek/);
    await expect(shell).not.toHaveClass(/sidebar-closed/);
    await expect(page.locator("#sidebar .sidebar-title", { hasText: "Дипломники" })).toBeVisible();
    expect((await page.locator(".shell-main").boundingBox())!.x).toBe(boardX);
    await page.mouse.move(700, 400);
    await expect(shell).toHaveClass(/sidebar-closed/);
    await expect(shell).not.toHaveClass(/sidebar-peek/);

    // Подсмотреть — не развернуть: после перезагрузки панель всё так же свёрнута.
    await page.reload();
    await page.mouse.move(700, 400);
    await expect(shell).toHaveClass(/sidebar-closed/);
    await expect(page.locator(".best-collapsed")).toBeVisible();

    // Вернуть как было — чтобы не влиять на другие тесты.
    await page.getByRole("button", { name: "Развернуть панель" }).click();
    // Закрытое «Лучшее время» — кнопка-сводка над картой: нажатие возвращает карточку.
    await page.locator(".best-collapsed").click();
    await expect(page.locator(".shell")).not.toHaveClass(/sidebar-closed/);
  });

  test("в сайдбаре — все встречи группы с «через N» и ответами", async ({ page }) => {
    await page.goto(group());
    const current = page.locator(".sidebar-current");
    await expect(current.locator(".sidebar-meetings li")).toHaveCount(2);
    await expect(current.locator(".sidebar-soon")).toHaveText(/через \d+ (ч|мин)/);
    await expect(current).toContainText("2/5 идут");
    // Чужая группа свёрнута в одну строку.
    await expect(page.locator(".sidebar-item details.sidebar-fold")).not.toHaveAttribute("open");
  });
});

test.describe("встречи", () => {
  test("у прошедшей встречи есть итоги, «Повторить» заполняет форму", async ({ page }) => {
    await page.goto(group());
    await page.getByRole("tab", { name: /Встречи/ }).click();
    await page.locator("details.past-meetings > summary").click();
    const past = page.locator("article.meeting", { hasText: "Подготовка к защите" });
    await expect(past.locator(".summary-text")).toContainText("слайды — Асель");
    await past.getByRole("button", { name: "Повторить" }).click();
    await expect(page.locator("#goal")).toHaveValue("Подготовка к защите");
    await expect(page.locator("#place")).toHaveValue("Аудитория 305");
    await expect(page.locator("#when-text")).toHaveValue(/15:00–16:30/);
  });
});

test.describe("моё расписание", () => {
  test("кисть «Неудобно» красит и сохраняется", async ({ page }) => {
    await page.goto(`${group()}/me`);
    await page.getByRole("radio", { name: "Неудобно" }).click();
    const cell = page.locator('td.cell[data-key="2:480"]');
    await cell.click();
    await expect(cell).toHaveClass(/soft/);
    await expect(page.locator(".savestate")).toContainText("Сохранено");

    await page.reload();
    await expect(page.locator('td.cell[data-key="2:480"]')).toHaveClass(/soft/);
    // Вернуть как было.
    await page.getByRole("radio", { name: "Неудобно" }).click();
    await page.locator('td.cell[data-key="2:480"]').click();
    await expect(page.locator('td.cell[data-key="2:480"]')).not.toHaveClass(/soft/);
    await expect(page.locator(".savestate")).toContainText("Сохранено");
  });

  test("разовая занятость: день не выбран заранее — случайное «Добавить» ничего не занимает", async ({ page }) => {
    await page.goto(`${group()}/me`);
    const form = page.locator("form.dated-quick");
    const add = form.getByRole("button", { name: "Добавить занятость" });
    await expect(form.getByRole("radio", { checked: true })).toHaveCount(0);
    await expect(add).toBeDisabled();
    await form.getByRole("radio", { name: "Завтра" }).click();
    await expect(add).toBeEnabled();
  });
});

test.describe("телефон", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("карта — один день крупными строками, дни переключаются", async ({ page }) => {
    await page.goto(group());
    await expect(page.locator(".heatmap table.week")).toBeHidden();
    const agenda = page.locator(".agenda");
    await expect(agenda).toBeVisible();
    await expect(agenda.locator(".agenda-row").first()).toBeVisible();

    const chips = page.locator(".heat-days .daychip");
    await chips.nth(6).click();
    await expect(chips.nth(6)).toHaveAttribute("aria-selected", "true");
    // Воскресенье: Дана работает с 20 до 22 — «нет: Дана» в вечерних строках.
    await expect(agenda).toContainText("нет: Дана");
  });
});

// Увеличение браузера меняет ширину страницы: 67% на экране 1440 — это 2150 px, 200% — 720.
test.describe("масштаб браузера", () => {
  const widths = [
    { zoom: "67%", width: 2150, height: 1343 },
    { zoom: "80%", width: 1800, height: 1125 },
    { zoom: "100%", width: 1440, height: 900 },
    { zoom: "125%", width: 1152, height: 720 },
    { zoom: "150%", width: 960, height: 600 },
    { zoom: "200%", width: 720, height: 450 },
  ];
  for (const { zoom, width, height } of widths) {
    test(`${zoom}: без горизонтальной прокрутки, карта и ответы на месте`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.goto(group());
      await expect(page.locator(".heatmap")).toBeVisible();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow).toBeLessThanOrEqual(1);

      const map = (await page.locator(".heatmap").boundingBox())!;
      const rail = (await page.locator(".board-rail").boundingBox())!;
      const pick = (await page.locator(".pick-bar").boundingBox())!;
      if (width >= 1500) {
        // Широко: ответы колонкой справа от карты, пустых полей по бокам нет.
        expect(rail.x).toBeGreaterThanOrEqual(map.x + map.width - 1);
        const main = (await page.locator("main.wrap").boundingBox())!;
        expect(width - (main.x + main.width)).toBeLessThan(width * 0.12);
      } else {
        // Уже — ответы над картой, не налезают на неё.
        expect(rail.y + rail.height).toBeLessThanOrEqual(map.y + 1);
      }
      // Полоса подбора — над картой (на широком экране колонка ответов начинается вровень с ней).
      expect(pick.y + pick.height).toBeLessThanOrEqual(map.y + 1);
      if (width < 1500) expect(pick.y + pick.height).toBeLessThanOrEqual(rail.y + 1);
      if (width >= 1024 && width < 1180) {
        // 125%: сайдбар сам стал полосой.
        expect((await page.locator("#sidebar").boundingBox())!.width).toBeLessThan(80);
      }
    });
  }

  test("«Общие окна» закрываются и возвращаются, выбор запоминается", async ({ page }) => {
    await page.goto(group());
    await page.getByRole("button", { name: "Скрыть «Общие окна»" }).click();
    await expect(page.locator(".windows-card")).toHaveCount(0);
    await page.reload();
    await expect(page.locator(".windows-collapsed")).toBeVisible();
    await page.locator(".windows-collapsed").click();
    await expect(page.locator(".windows-card")).toBeVisible();
  });

  test("на узком экране полоса подбора — одна строка, раскрывается", async ({ page }) => {
    await page.setViewportSize({ width: 720, height: 450 });
    await page.goto(group());
    const summary = page.locator(".pick-summary");
    await expect(summary).toBeVisible();
    await expect(page.locator(".pick-body")).toBeHidden();
    await summary.click();
    await expect(page.locator(".pick-body")).toBeVisible();
    await expect(page.locator(".seg [role=radio]").first()).toBeVisible();
  });
});

test.describe("приглашение и установка", () => {
  test("QR на весь экран, манифест и иконки на месте", async ({ page, request }) => {
    await page.goto(`${group()}/qr`);
    await expect(page.locator("svg.qr")).toBeVisible();
    await expect(page.getByText("SMOK E001")).toBeVisible();

    const manifest = await request.get("/manifest.webmanifest");
    expect((await manifest.json()).name).toBe("QairuCowork");
    const icon = await request.get("/icon-192.png");
    expect(icon.headers()["content-type"]).toContain("image/png");
    const botAvatar = await request.get("/bot-avatar.png");
    expect(botAvatar.headers()["content-type"]).toContain("image/png");

    // Превью ссылки-приглашения в мессенджере: робот приходит без входа.
    const invite = await (await request.get(`${group()}/join`)).text();
    expect(invite).toContain('property="og:title" content="Присоединиться к группе «ИС-21»"');
    expect(invite).toContain('property="og:image"');
    const preview = await request.get("/opengraph-image");
    expect(preview.headers()["content-type"]).toContain("image/png");
  });
});

test.describe("вступление по ссылке", () => {
  test("открытая самим ссылка вступает сразу, переход с чужого сайта — только по кнопке", async ({ page }) => {
    const { url } = state();

    // Открыл сам (из приложения, по QR, из закладки) — сразу в группе.
    const direct = await page.goto("/g/smoke004/join");
    await expect(page).toHaveURL(/\/g\/smoke004(\/welcome|\/me)?(\?|$)/);
    expect(direct?.headers()["content-security-policy"]).toContain("frame-ancestors 'self' https://*.telegram.org");

    // Ссылка на чужой странице: 127.0.0.1 для браузера — другой сайт, чем localhost.
    await page.goto(`${url.replace("localhost", "127.0.0.1")}/api/healthz`);
    await page.setContent(`<a href="${url}/g/smoke003/join">приглашение</a>`);
    await page.getByRole("link", { name: "приглашение" }).click();
    const confirm = page.getByRole("button", { name: "Присоединиться" });
    await expect(confirm).toBeVisible();
    await confirm.click();
    await expect(page).toHaveURL(/\/g\/smoke003(\/welcome|\/me)?(\?|$)/);
  });
});

test.describe("мини-апп", () => {
  test("приглашение ?startapp=<код> открывает эту группу и вступает, а не последнюю", async ({ page }) => {
    // Настоящий скрипт Telegram не нужен: подставляем мини-апп с кодом приглашения.
    await page.route("https://telegram.org/**", (route) => route.abort());
    await page.addInitScript(() => {
      window.Telegram = {
        WebApp: { initData: "query_id=e2e", initDataUnsafe: { start_param: "smoke005" }, ready() {}, expand() {} },
      };
    });
    await page.goto("/");
    await expect(page).toHaveURL(/\/g\/smoke005(\/welcome|\/me)?(\?|$)/);
  });
});

test.describe("мини-апп: разрешение писать", () => {
  test("без разрешения — предложение; после «Разрешить» оно исчезает", async ({ page }) => {
    await page.route("https://telegram.org/**", (route) => route.abort());
    await page.addInitScript(() => {
      window.Telegram = {
        WebApp: {
          initData: "query_id=e2e",
          initDataUnsafe: { user: { allows_write_to_pm: false } },
          ready() {},
          expand() {},
          requestWriteAccess(callback) {
            callback?.(true);
          },
        },
      };
    });
    await page.goto(group());
    const prompt = page.getByText("Разреши боту писать тебе");
    await expect(prompt).toBeVisible();
    await page.getByRole("button", { name: "Разрешить" }).click();
    await expect(prompt).toBeHidden();
  });
});

test.describe("редактор на телефоне", () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

  test("один день крупными клетками: выбор дня, отметка сохраняется", async ({ page }) => {
    await page.goto(`${group()}/me`);
    // Неделя в семь колонок на 375px не показывается — вместо неё дневной вид.
    await expect(page.locator(".gridwrap > table.week.editor:not(.day)")).toBeHidden();
    await expect(page.locator(".editor-day")).toBeVisible();

    await page.getByRole("tab", { name: "Четверг" }).click();
    const cell = page.locator('td.cell[data-day-key="3:540"]');
    // Цель нажатия — не меньше 44px с обеих сторон.
    const box = (await cell.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);

    await cell.tap();
    await expect(cell).toHaveClass(/busy/);
    await expect(cell).toContainText("занят");
    await expect(page.locator(".savestate")).toContainText("Сохранено");
    // Счётчик занятых пар у дня.
    await expect(page.getByRole("tab", { name: "Четверг" })).toContainText("1");

    await page.reload();
    await page.getByRole("tab", { name: "Четверг" }).click();
    await expect(page.locator('td.cell[data-day-key="3:540"]')).toHaveClass(/busy/);
    // Вернуть как было.
    await page.locator('td.cell[data-day-key="3:540"]').tap();
    await expect(page.locator('td.cell[data-day-key="3:540"]')).not.toHaveClass(/busy/);
    await expect(page.locator(".savestate")).toContainText("Сохранено");
  });
});

test.describe("клавиатура", () => {
  test("стрелки ходят по клеткам карты группы", async ({ page }) => {
    await page.goto(group());
    const cells = page.locator(".heatmap table.week.periods td.cell");
    await cells.nth(0).focus();
    await page.keyboard.press("ArrowRight");
    await expect(cells.nth(1)).toBeFocused();
    await page.keyboard.press("ArrowDown");
    // В ряду семь дней: вниз — та же колонка следующего ряда.
    await expect(cells.nth(8)).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft");
    // На краю фокус стоит на месте.
    await expect(cells.nth(7)).toBeFocused();
  });

  test("стрелки ходят по клеткам редактора и перешагивают перерыв", async ({ page }) => {
    await page.goto(`${group()}/me`);
    const at = (key: string) => page.locator(`td.cell[data-key="${key}"]`);
    await at("0:480").focus();
    await page.keyboard.press("ArrowDown");
    await expect(at("0:540")).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(at("1:540")).toBeFocused();
    await page.keyboard.press("ArrowDown");
    // После 3-й пары перерыв 20 минут — отдельной строкой, стрелка её пропускает.
    await page.keyboard.press("ArrowDown");
    await expect(at("1:670")).toBeFocused();
    // Стрелки ничего не красят.
    await expect(page.locator("td.cell.busy[data-key^='1:']")).toHaveCount(0);
  });
});

test.describe("состояния", () => {
  test("пока окна пересчитываются, карточка показывает загрузку", async ({ page }) => {
    await page.goto(group());
    await page.route("**/api/g/*/state**", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await route.continue();
    });
    // Длина встречи — кнопками в полосе подбора, пересчитываются и «Общие окна».
    await page.locator(".pick-bar .seg [role=radio]").nth(2).click();
    const card = page.locator(".windows-card");
    await expect(card).toHaveAttribute("aria-busy", "true");
    // Бегущая полоса — псевдоэлемент поверх карточки.
    const bar = await card.evaluate((element) => getComputedStyle(element, "::before").content);
    expect(bar).not.toBe("none");
    await expect(card).toHaveAttribute("aria-busy", "false");
  });

  test("мини-апп: «Готово» — цветом главной кнопки сайта, контраст AA", async ({ page }) => {
    await page.route("https://telegram.org/**", (route) => route.abort());
    await page.addInitScript(() => {
      const params: Record<string, unknown>[] = [];
      (window as unknown as { __mainParams: typeof params }).__mainParams = params;
      const button = {
        setParams(next: Record<string, unknown>) {
          params.push(next);
          return button;
        },
        setText() {
          return button;
        },
        show() {
          return button;
        },
        hide() {
          return button;
        },
        onClick() {
          return button;
        },
        offClick() {
          return button;
        },
        showProgress() {
          return button;
        },
        hideProgress() {
          return button;
        },
      };
      window.Telegram = {
        WebApp: {
          initData: "query_id=e2e",
          initDataUnsafe: { user: { allows_write_to_pm: true } },
          colorScheme: "dark",
          ready() {},
          expand() {},
          MainButton: button,
        } as never,
      };
    });
    await page.goto(`${group()}/me`);
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __mainParams: { color?: string }[] }).__mainParams.at(-1)?.color))
      .toBe("#c8f560");
    const last = await page.evaluate(
      () => (window as unknown as { __mainParams: { text_color?: string }[] }).__mainParams.at(-1)?.text_color,
    );
    expect(last).toBe("#131619");
  });
});

test.describe("без скачков", () => {
  test("доска группы грузится без сдвигов макета", async ({ page }) => {
    await page.addInitScript(() => {
      (window as unknown as { __cls: number }).__cls = 0;
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean })[]) {
          if (!entry.hadRecentInput) (window as unknown as { __cls: number }).__cls += entry.value;
        }
      }).observe({ type: "layout-shift", buffered: true });
    });
    await page.goto(group(), { waitUntil: "networkidle" });
    await page.waitForTimeout(800);
    // Раньше прошедшее сегодня окно исчезало из «Лучшего времени» после
    // загрузки, и всё ниже прыгало вверх: 0,026 вечером.
    expect(await page.evaluate(() => (window as unknown as { __cls: number }).__cls)).toBeLessThan(0.005);
  });
});

test.describe("витрина лендинга", () => {
  test("заголовок и время набраны шрифтами сайта, витрина и манифест на месте", async ({ page }) => {
    // Гость: витрина и формы «по коду» и «создать» под ней.
    await page.context().clearCookies();
    await page.goto("/");
    const family = (selector: string) =>
      page.locator(selector).first().evaluate((element) => getComputedStyle(element).fontFamily);
    expect(await family(".hero h1")).toMatch(/Onest/);
    expect(await family(".demo-ring-time")).toMatch(/JetBrains/);
    await expect(page.locator(".manifest")).toBeVisible();
  });

  test("вошедший видит витрину, группы — в сайдбаре, который раскрывается с полосы", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator(".hero")).toBeVisible();
    const shell = page.locator(".landing-shell");
    // Курсор новой страницы стоит в (0, 0) — прямо на полосе, и Chrome может
    // раскрыть по нему сайдбар сразу после загрузки. Уводим мышь на витрину.
    await page.mouse.move(700, 400);
    await expect(shell).toHaveClass(/sidebar-closed/);

    // Мышь на полосе — сайдбар раскрыт, без затемнения фона; ушла с него — свёрнут.
    await page.locator("#sidebar").hover();
    await expect(shell).toHaveClass(/landing-open/);
    await expect(page.locator("#sidebar")).toContainText("ИС-21");
    await expect(page.locator("#join-code")).toBeVisible();
    await expect(page.locator(".landing-scrim")).toHaveCount(0);
    await page.locator("#join-code").hover();
    await expect(shell).toHaveClass(/landing-open/);
    await page.mouse.move(700, 400);
    await expect(shell).toHaveClass(/sidebar-closed/);

    // Без мыши (сенсорный экран) нажатие по знаку группы в полосе сначала
    // раскрывает сайдбар, а не уводит в группу.
    await page.locator("#sidebar .sidebar-group").first().dispatchEvent("click");
    await expect(shell).toHaveClass(/landing-open/);
    await expect(page).toHaveURL(/\/$/);
    await expect(page.locator(".landing-scrim")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(shell).toHaveClass(/sidebar-closed/);

    // «Создать группу» — окно поверх страницы; ссылка /#create открывает его отовсюду.
    await page.goto("/#create");
    await expect(page.locator(".create-dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".create-dialog")).toBeHidden();
  });

  test("на телефоне сайдбар групп открывает кнопка «Мои группы» в шапке", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await expect(page.locator("#sidebar")).toBeHidden();
    await page.getByRole("button", { name: /Мои группы/ }).click();
    await expect(page.locator("#sidebar")).toBeVisible();
    await expect(page.locator("#sidebar")).toContainText("ИС-21");
    await page.locator(".landing-scrim").click({ position: { x: 370, y: 400 } });
    await expect(page.locator("#sidebar")).toBeHidden();
  });
});

/**
 * Предки слоя с position: fixed, которые зажимают его в себе (transform,
 * filter, backdrop-filter…): слой встаёт от них, а не от окна, и обрезается.
 */
function fixedTraps(page: Page, selector: string): Promise<string[]> {
  return page.locator(selector).evaluate((layer) => {
    const traps: string[] = [];
    for (let node = layer.parentElement; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      const hit = (["transform", "translate", "scale", "rotate", "filter", "backdropFilter", "perspective", "contain"] as const)
        .filter((key) => !["none", "auto", "normal", ""].includes(style[key] as string))
        .map((key) => `${key}=${style[key]}`);
      if (hit.length) traps.push(`${node.className || node.tagName}: ${hit.join(", ")}`);
    }
    return traps;
  });
}

test("узкий телефон (360 px): ряд вкладок влезает, подписи не вылезают за свои кнопки", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  for (const path of [group(), "/friends"]) {
    await page.goto(path);
    const tabs = page.locator(".tabs").first();
    await expect(tabs).toHaveAttribute("data-thumb", "live");
    const clipped = await tabs.evaluate((list) =>
      [...list.querySelectorAll<HTMLElement>(".tab")]
        .filter((tab) => tab.scrollWidth > tab.clientWidth + 1)
        .map((tab) => tab.textContent),
    );
    expect(clipped, path).toEqual([]);
    // Со счётчиками («Встречи 2», «Заявки 1») ряд целиком, без прокрутки вбок.
    expect(await tabs.evaluate((list) => list.scrollWidth - list.clientWidth), path).toBeLessThanOrEqual(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  }
  // 320 px: ряд листается, но выбранная последняя вкладка видна целиком.
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto("/friends?tab=privacy");
  const tabs = page.locator(".tabs").first();
  await expect(tabs).toHaveAttribute("data-thumb", "live");
  const hidden = await tabs.evaluate((list) => {
    const box = list.getBoundingClientRect();
    const tab = list.querySelector<HTMLElement>('[aria-selected="true"]')!.getBoundingClientRect();
    return Math.max(box.left - tab.left, tab.right - box.right, 0);
  });
  expect(hidden).toBeLessThanOrEqual(1);
});

test.describe("панель профиля — на весь экран, откуда ни открой", () => {
  test("из сайдбара на компьютере — шторка слева во всю высоту", async ({ page }) => {
    await page.goto(group());
    await page.locator(".sidebar-foot").getByRole("button", { name: "Профиль" }).click();
    const panel = page.locator(".profile-panel");
    await expect(panel).toBeVisible();
    await expect.poll(async () => (await panel.boundingBox())?.height).toBe(900);
    expect(await fixedTraps(page, ".profile-overlay")).toEqual([]);
  });

  test("из шапки (липкая, но шторку не зажимает): друзья на компьютере и группа на телефоне", async ({ page }) => {
    // Сайдбара здесь нет: шторка открывается из липкой шапки.
    await page.goto("/friends");
    await page.locator(".topbar").getByRole("button", { name: "Профиль" }).click();
    const panel = page.locator(".profile-panel");
    await expect(panel).toBeVisible();
    await expect.poll(async () => (await panel.boundingBox())?.height).toBe(900);
    expect(await fixedTraps(page, ".profile-overlay")).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(page.locator(".profile-overlay")).toHaveCount(0);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(group());
    await page.locator(".topbar").getByRole("button", { name: "Профиль" }).click();
    await expect(panel).toBeVisible();
    // Шторка снизу: во всю ширину и прижата к нижнему краю.
    await expect
      .poll(async () => {
        const box = await panel.boundingBox();
        return box ? [Math.round(box.width), Math.round(box.y + box.height)] : null;
      })
      .toEqual([390, 844]);
  });

  test("окно клетки карты встаёт по центру окна", async ({ page }) => {
    await page.goto(group());
    await page.locator("table.week.periods td.cell").nth(20).click();
    await expect(page.locator(".cell-popover")).toBeVisible();
    expect(await fixedTraps(page, ".cell-popover-overlay")).toEqual([]);
    const overlay = (await page.locator(".cell-popover-overlay").boundingBox())!;
    expect([overlay.width, overlay.height]).toEqual([1440, 900]);
  });
});

test.describe("движение — один вход страницы, дальше только отклик", () => {
  test("при загрузке играет только общий вход, подложка вкладки уже на месте", async ({ page }) => {
    await page.goto(group());
    const tabs = page.locator(".tabs");
    await expect(tabs).toHaveAttribute("data-thumb", "live");
    await expectCalmAfterEntrance(page);
    // Подложка стоит под выбранной вкладкой, а залита теперь не сама кнопка.
    const placed = await tabs.evaluate((list) => {
      const active = list.querySelector<HTMLElement>('[aria-selected="true"]')!;
      return {
        x: getComputedStyle(list, "::before").translate.split(" ")[0],
        left: `${active.offsetLeft}px`,
        fill: getComputedStyle(active).backgroundColor,
      };
    });
    expect(placed.x).toBe(placed.left);
    expect(placed.fill).toBe("rgba(0, 0, 0, 0)");
  });

  test("ответ на встречу возвращает ту же страницу — вход не играет второй раз", async ({ page }) => {
    await page.goto(group());
    await expect(page.locator("html")).toHaveAttribute("data-entered");
    await page.evaluate(() => {
      const seen: string[] = [];
      (window as unknown as { __entrance: string[] }).__entrance = seen;
      document.addEventListener("animationstart", (event) => {
        if (/^(page-in|head-in)$/.test(event.animationName)) seen.push(event.animationName);
      });
    });
    await page.getByRole("tab", { name: /Встречи/ }).click();
    const answer = page.locator("#panel-meetings").getByRole("button", { name: "Может", exact: true }).first();
    await Promise.all([page.waitForResponse((response) => response.request().method() === "POST"), answer.click()]);
    await expect(answer).toHaveClass(/active/);
    expect(await page.evaluate(() => (window as unknown as { __entrance: string[] }).__entrance)).toEqual([]);
    // Другой адрес — вход свой: отметка снимается и ставится заново.
    await page.getByRole("link", { name: "Моё расписание" }).first().click();
    await expect(page).toHaveURL(/\/me$/);
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __entrance: string[] }).__entrance.includes("head-in")))
      .toBe(true);
  });

  test("вкладки: подложка переезжает, содержимое приходит сбоку", async ({ page }) => {
    await page.goto(group());
    const tabs = page.locator(".tabs");
    await expect(tabs).toHaveAttribute("data-thumb", "live");
    await page.getByRole("tab", { name: /Встречи/ }).click();
    const moving = await running(page);
    expect(moving).toContain("translate @ tabs::before");
    expect(moving.some((entry) => entry.startsWith("script @"))).toBe(true);
    // Доехала ровно под новую вкладку.
    await expect
      .poll(() =>
        tabs.evaluate((list) => {
          const active = list.querySelector<HTMLElement>('[aria-selected="true"]')!;
          return getComputedStyle(list, "::before").translate.split(" ")[0] === `${active.offsetLeft}px`;
        }),
      )
      .toBe(true);
    await expect(page.locator("#panel-meetings")).toBeVisible();
  });

  test("окно клетки и панель профиля доигрывают уход и уже не нажимаются", async ({ page }) => {
    await page.goto(group());
    await page.locator("table.week.periods td.cell").nth(20).click();
    const overlay = page.locator(".cell-popover-overlay");
    await expect(overlay).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(overlay).toHaveAttribute("data-leaving");
    await expect(overlay).toHaveAttribute("inert");
    await expect(overlay).toHaveCount(0);

    await page.locator(".sidebar-foot").getByRole("button", { name: "Профиль" }).click();
    const panel = page.locator(".profile-overlay");
    await expect(panel).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(panel).toHaveAttribute("data-leaving");
    await expect(panel).toHaveCount(0);
  });

  test("«меньше движения»: ни анимаций, ни задержки ухода", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(group());
    await page.getByRole("tab", { name: /Встречи/ }).click();
    await page.getByRole("tab", { name: /Время/ }).click();
    await page.locator("table.week.periods td.cell").nth(20).click();
    await expect(page.locator(".cell-popover")).toBeVisible();
    expect(await running(page)).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(page.locator(".cell-popover-overlay")).toHaveCount(0);
  });
});
