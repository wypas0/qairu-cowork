"use client";

import { useRef } from "react";

import { THEME_COOKIE, THEMES, type Theme } from "@/lib/theme";
import { calm, useThumb } from "./motion";

/**
 * Применить тему: атрибут data-theme на <html> меняется сразу, без
 * перезагрузки, а выбор запоминается в куке на год — сервер при следующем
 * рендере поставит тот же атрибут.
 */
export function applyTheme(next: Theme) {
  const root = document.documentElement;
  if (next === "system") delete root.dataset.theme;
  else root.dataset.theme = next;
  document.cookie = `${THEME_COOKIE}=${next}; path=/; max-age=${60 * 60 * 24 * 365}; samesite=lax`;
}

/** Новая тема раскрывается кругом от нажатой кнопки, а не перекрашивает страницу рывком. */
function revealFrom(button: HTMLElement, swap: () => void) {
  const rect = button.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  document
    .startViewTransition(swap)
    .ready.then(() =>
      document.documentElement.animate(
        { clipPath: [`circle(0 at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
        { duration: 560, easing: "cubic-bezier(0.22, 1, 0.36, 1)", pseudoElement: "::view-transition-new(root)" },
      ),
    )
    // Переход прервали (вкладка скрыта, нажали ещё раз) — тема уже применена.
    .catch(() => {});
}

/** Переключатель темы: «как в системе», светлая, тёмная. */
export function ThemeSwitch({
  value,
  onChange,
  labels,
}: {
  value: Theme;
  onChange: (next: Theme) => void;
  labels: { title: string } & Record<Theme, string>;
}) {
  const box = useRef<HTMLDivElement>(null);
  useThumb(box, value);
  return (
    <div className="pp-theme" role="radiogroup" aria-label={labels.title} ref={box}>
      {THEMES.map((option) => (
        <button
          key={option}
          type="button"
          role="radio"
          aria-checked={value === option}
          onClick={(event) => {
            const swap = () => applyTheme(option);
            if (!calm() && typeof document.startViewTransition === "function") revealFrom(event.currentTarget, swap);
            else swap();
            onChange(option);
          }}
        >
          {labels[option]}
        </button>
      ))}
    </div>
  );
}
