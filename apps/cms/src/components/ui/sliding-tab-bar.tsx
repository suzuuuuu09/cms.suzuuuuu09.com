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
  /** The scroll container (mask fades, overflow) around the tab row. */
  containerClassName?: string;
  /** Extra classes for the relative row that carries the band. */
  innerClassName?: string;
}

/**
 * A tab row whose indigo band slides from the old tab to the new one instead
 * of jumping. The band is a single aria-hidden element moved with
 * translateX/scaleX; measuring happens in a layout effect so the move starts
 * from the previous tab's place in the same frame. First placement and
 * resizes snap without animating. When a tab cannot be measured (a hidden
 * pane, happy-dom) the selected tab keeps its own border as the cue.
 */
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
  // Whether the band has ever been placed: the first placement must snap,
  // later selections slide.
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

  // Width changes (pane toggled, window resized, fonts settling) re-place the
  // band instantly rather than sliding it to a moving target.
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
            // Ghost for both: a fill on the chosen tab would add a second cue
            // on top of the band (ADR-088).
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
