import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { tabClass } from "@/components/ui/styles";

export interface SlidingTab {
  value: string;
  label: string;
}

interface SlidingTabBarProps {
  ariaLabel: string;
  tabs: ReadonlyArray<SlidingTab>;
  value: string;
  onChange: (value: string) => void;
  containerClassName?: string;
  innerClassName?: string;
}

export function SlidingTabBar({
  ariaLabel,
  tabs,
  value,
  onChange,
  containerClassName,
  innerClassName,
}: SlidingTabBarProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const indicatorRef = useRef<HTMLSpanElement>(null);
  const [measurable, setMeasurable] = useState(false);
  const valueRef = useRef(value);
  valueRef.current = value;
  const placedRef = useRef(false);

  const measure = useCallback((instant: boolean) => {
    const inner = innerRef.current;
    const indicator = indicatorRef.current;
    if (!inner || !indicator) {
      return;
    }
    const selected = Array.from(inner.querySelectorAll<HTMLElement>("[data-tab-value]")).find(
      (tab) => tab.dataset.tabValue === valueRef.current,
    );
    if (!selected || selected.offsetWidth === 0) {
      setMeasurable(false);
      return;
    }
    const transform = `translateX(${selected.offsetLeft}px) scaleX(${selected.offsetWidth})`;
    if (instant) {
      // No transition for this frame: suppress, place, flush, restore.
      indicator.style.transition = "none";
      indicator.style.transform = transform;
      void indicator.offsetWidth;
      indicator.style.transition = "";
    } else {
      indicator.style.transform = transform;
    }
    placedRef.current = true;
    setMeasurable(true);
  }, []);

  useLayoutEffect(() => {
    measure(!placedRef.current);
  }, [value, measure]);

  useEffect(() => {
    if (typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(() => measure(true));
    if (scrollRef.current) {
      observer.observe(scrollRef.current);
    }
    if (innerRef.current) {
      observer.observe(innerRef.current);
    }
    return () => observer.disconnect();
  }, [measure]);

  return (
    <div ref={scrollRef} role="group" aria-label={ariaLabel} className={containerClassName}>
      <div ref={innerRef} className={`relative flex ${innerClassName ?? ""}`}>
        {tabs.map((tab) => (
          <Button
            key={tab.value}
            size="sm"
            variant="ghost"
            aria-pressed={value === tab.value}
            data-tab-value={tab.value}
            className={tabClass(value === tab.value, !measurable)}
            onClick={() => onChange(tab.value)}
          >
            {tab.label}
          </Button>
        ))}
        <span
          ref={indicatorRef}
          aria-hidden="true"
          className={`tab-indicator ${measurable ? "" : "invisible"}`}
        />
      </div>
    </div>
  );
}
