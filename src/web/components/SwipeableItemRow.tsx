import React, { useRef, useState } from 'react';
import { Trash2 } from 'lucide-react';

const DELETE_BUTTON_WIDTH = 88;
const SWIPE_DEADZONE = 10;

interface SwipeableItemRowProps {
  itemId: string;
  itemName: string;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  onDelete: () => void;
  children: React.ReactNode;
  className?: string;
  draggable?: boolean;
  onDragStart?: React.DragEventHandler<HTMLDivElement>;
  onDragOver?: React.DragEventHandler<HTMLDivElement>;
  onDrop?: React.DragEventHandler<HTMLDivElement>;
  onDragEnd?: React.DragEventHandler<HTMLDivElement>;
  testId?: string;
}

/**
 * Mobile & tablet swipe-left-to-delete wrapper (iOS iMessage / WhatsApp pattern).
 * Swiping right-to-left reveals a red Delete confirmation button; the item is only
 * deleted when the user actively taps that red button.
 */
export function SwipeableItemRow({
  itemId,
  itemName,
  isOpen,
  onOpenChange,
  onDelete,
  children,
  className = '',
  draggable,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
  testId,
}: SwipeableItemRowProps) {
  const [dragOffset, setDragOffset] = useState<number | null>(null);
  const gestureRef = useRef<{
    startX: number;
    startY: number;
    startOffset: number;
    axis: 'none' | 'x' | 'y';
    lastOffset: number;
    suppressNextClick: boolean;
  }>({
    startX: 0,
    startY: 0,
    startOffset: 0,
    axis: 'none',
    lastOffset: 0,
    suppressNextClick: false,
  });

  const translateX = dragOffset !== null ? dragOffset : isOpen ? -DELETE_BUTTON_WIDTH : 0;

  function handleTouchStart(e: React.TouchEvent<HTMLDivElement>) {
    if (e.touches.length !== 1) return;
    const t = e.touches[0]!;
    const baseOffset = isOpen ? -DELETE_BUTTON_WIDTH : 0;
    gestureRef.current = {
      startX: t.clientX,
      startY: t.clientY,
      startOffset: baseOffset,
      axis: 'none',
      lastOffset: baseOffset,
      suppressNextClick: false,
    };
  }

  function handleTouchMove(e: React.TouchEvent<HTMLDivElement>) {
    if (e.touches.length !== 1) return;
    const g = gestureRef.current;
    if (g.axis === 'y') return;

    const t = e.touches[0]!;
    const dx = t.clientX - g.startX;
    const dy = t.clientY - g.startY;

    if (g.axis === 'none') {
      if (Math.abs(dx) < SWIPE_DEADZONE && Math.abs(dy) < SWIPE_DEADZONE) return;
      if (Math.abs(dy) >= Math.abs(dx)) {
        g.axis = 'y';
        return;
      }
      g.axis = 'x';
    }

    const raw = g.startOffset + dx;
    let clamped: number;
    if (raw > 0) {
      clamped = 0;
    } else if (raw < -DELETE_BUTTON_WIDTH) {
      // Gentle rubber-band past the button width
      clamped = -DELETE_BUTTON_WIDTH + (raw + DELETE_BUTTON_WIDTH) * 0.25;
      clamped = Math.max(-DELETE_BUTTON_WIDTH - 24, clamped);
    } else {
      clamped = raw;
    }

    g.lastOffset = clamped;
    setDragOffset(clamped);
  }

  function handleTouchEnd() {
    const g = gestureRef.current;
    if (g.axis === 'x') {
      const shouldOpen = g.lastOffset <= -DELETE_BUTTON_WIDTH / 2;
      g.suppressNextClick = true;
      setDragOffset(null);
      onOpenChange(shouldOpen);
    } else {
      setDragOffset(null);
    }
    g.axis = 'none';
  }

  return (
    <div className={`swipe-row-wrap${isOpen ? ' swipe-open' : ''}`} data-testid={testId}>
      <div className="swipe-row-actions" aria-hidden={!isOpen}>
        <button
          type="button"
          className="swipe-delete-btn"
          aria-label={`Delete ${itemName}`}
          tabIndex={isOpen ? 0 : -1}
          data-testid={`swipe-delete-btn-${itemId}`}
          onClick={(e) => {
            e.stopPropagation();
            onOpenChange(false);
            onDelete();
          }}
        >
          <Trash2 size={18} aria-hidden="true" />
          <span>Delete</span>
        </button>
      </div>

      <div
        className={`swipe-row-content ${className}`}
        style={{
          transform: `translate3d(${translateX}px, 0, 0)`,
          transition: dragOffset !== null ? 'none' : undefined,
        }}
        draggable={draggable && !isOpen}
        onDragStart={onDragStart}
        onDragOver={onDragOver}
        onDrop={onDrop}
        onDragEnd={onDragEnd}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchEnd}
        onClickCapture={(e) => {
          if (gestureRef.current.suppressNextClick) {
            gestureRef.current.suppressNextClick = false;
            e.preventDefault();
            e.stopPropagation();
            return;
          }
          if (isOpen) {
            e.preventDefault();
            e.stopPropagation();
            onOpenChange(false);
          }
        }}
      >
        {children}
      </div>
    </div>
  );
}
