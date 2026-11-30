"use client";

import { useRef } from "react";

interface HorizontalScrollerProps {
  children: React.ReactNode;
  className?: string;
  contentClassName?: string;
  ariaLabel?: string;
  role?: string;
}

/**
 * Pure, button-free horizontal scroller supporting smooth mouse-wheel scrolling
 * and natural click-and-drag panning on desktop & touchscreens.
 */
export function HorizontalScroller({
  children,
  className = "",
  contentClassName = "flex items-center gap-1.5",
  ariaLabel,
  role,
}: HorizontalScrollerProps) {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef({
    isDown: false,
    startX: 0,
    startScrollLeft: 0,
    moved: false,
  });

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    const el = scrollerRef.current;
    if (!el) return;
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      el.scrollLeft += e.deltaY;
    }
  };

  const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    const el = scrollerRef.current;
    if (!el) return;
    dragRef.current = {
      isDown: true,
      startX: e.clientX,
      startScrollLeft: el.scrollLeft,
      moved: false,
    };
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    const el = scrollerRef.current;
    if (!d.isDown || !el) return;
    const dx = e.clientX - d.startX;
    if (Math.abs(dx) > 5) {
      d.moved = true;
      el.scrollLeft = d.startScrollLeft - dx;
    }
  };

  const handleClickCapture = (e: React.MouseEvent<HTMLDivElement>) => {
    if (dragRef.current.moved) {
      e.preventDefault();
      e.stopPropagation();
      dragRef.current.moved = false;
    }
  };

  const endDrag = () => {
    dragRef.current.isDown = false;
  };

  return (
    <div
      ref={scrollerRef}
      role={role}
      aria-label={ariaLabel}
      onWheel={handleWheel}
      onMouseDown={handleMouseDown}
      onMouseMove={handleMouseMove}
      onMouseUp={endDrag}
      onMouseLeave={endDrag}
      onClickCapture={handleClickCapture}
      className={`overflow-x-auto no-scrollbar select-none cursor-grab active:cursor-grabbing ${contentClassName} ${className}`}
    >
      {children}
    </div>
  );
}
