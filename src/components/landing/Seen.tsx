"use client";

import { useEffect, useRef } from "react";

import { calm } from "../motion";

/**
 * Дети появляются снизу по очереди, когда до них докрутили.
 *
 * Прячем только то, что при загрузке ещё ниже окна: разметка с сервера видна
 * сразу, без JS и при «меньше движения» ничего не скрыто. Показали — больше
 * не следим. Оформление — `[data-rise]` в landing.css.
 */
export function Seen({
  as: Tag = "div",
  id,
  className,
  children,
}: {
  as?: "div" | "h2";
  id?: string;
  className: string;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement & HTMLHeadingElement>(null);

  useEffect(() => {
    const box = ref.current;
    if (!box || calm()) return;
    const items = ([...box.children] as HTMLElement[]).filter(
      (item) => item.getBoundingClientRect().top > window.innerHeight,
    );
    const observer = new IntersectionObserver(
      (entries) => {
        // Вошли разом (ряд плиток, быстрая прокрутка) — очередь считаем внутри этой порции.
        entries
          .filter((entry) => entry.isIntersecting)
          .forEach((entry, index) => {
            const item = entry.target as HTMLElement;
            item.style.setProperty("--i", String(index));
            item.dataset.rise = "in";
            observer.unobserve(item);
          });
      },
      { rootMargin: "0px 0px -8% 0px" },
    );
    for (const item of items) {
      item.dataset.rise = "wait";
      observer.observe(item);
    }
    return () => {
      observer.disconnect();
      for (const item of items) delete item.dataset.rise;
    };
  }, []);

  return (
    <Tag ref={ref} id={id} className={className}>
      {children}
    </Tag>
  );
}
