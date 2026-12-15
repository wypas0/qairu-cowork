import Link from "next/link";
import { Fragment } from "react";

import { DEMO_PEOPLE } from "@/core/landingDemo";
import { tn, translator, weekdayShort } from "@/i18n";
import { HeroDemo, type HeroDemoLabels } from "./HeroDemo";
import { OpenGroupsButton } from "./OpenGroupsButton";

/** Слова заголовка — отдельными блоками: каждое поднимается из-под своей маски (landing.css). */
function words(title: string) {
  return title.split(" ").map((word, index) => (
    <Fragment key={index}>
      {index > 0 && " "}
      <span className="hero-word" style={{ "--i": index } as React.CSSProperties}>
        {word}
      </span>
    </Fragment>
  ));
}

/** Тексты витрины: формы с числом считаются здесь, словари в браузер не едут. */
function demoLabels(lang: string): HeroDemoLabels {
  const t = translator(lang);
  const total = DEMO_PEOPLE.length;
  return {
    days: [0, 1, 2, 3, 4].map((weekday) => weekdayShort(lang, weekday)),
    caption: t("w_l_demo_caption"),
    people: t("w_l_demo_people"),
    all: t("w_best_all"),
    freeOf: Array.from({ length: total + 1 }, (_, n) => tn(lang, "w_l_free_of", n, { total })),
    live: t("w_l_demo_live", { total, n: "{n}", day: "{day}", time: "{time}", free: "{free}" }),
    last: t("w_l_demo_last", { name: "{name}" }),
    hint: t("w_l_demo_hint"),
    legendAll: t("w_legend_all"),
    legendNone: t("w_legend_none"),
  };
}

/**
 * Л1. Витрина: заголовок, две кнопки и живая карта недели во всю ширину.
 * Тёмная в обеих темах: на ней клетки карты горят ярче всего.
 */
export function Hero({ lang, signedIn, createHref }: { lang: string; signedIn: boolean; createHref: string }) {
  const t = translator(lang);
  return (
    <section className="hero">
      <div className="hero-top">
        <h1 className="type-display">{words(t("w_hero_title"))}</h1>
        <div className="hero-side">
          <p className="lead">{t("w_hero_lead")}</p>
          <div className="hero-actions">
            {signedIn ? (
              // Окно «Создать группу» открывает CreateGroupDialog по ссылке на #create.
              <a className="btn btn-primary" href={createHref}>
                {t("w_create")}
              </a>
            ) : (
              <Link className="btn btn-primary" href={createHref}>
                {t("w_create")}
              </Link>
            )}
            {signedIn ? (
              <OpenGroupsButton label={t("w_l_hero_code")} />
            ) : (
              <a className="btn" href="#join">
                {t("w_l_hero_code")}
              </a>
            )}
          </div>
        </div>
      </div>
      {/* Сразу показываем сам продукт, а не рассказ о нём. */}
      <HeroDemo labels={demoLabels(lang)} />
    </section>
  );
}
