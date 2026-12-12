import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import { pick, type Lang } from '../lib/i18n';

export type CollapsedState = Record<string, boolean>;

interface LayoutContextValue {
  lang: Lang;
  order: string[];
  collapsed: CollapsedState;
  draggingId: string | null;
  dropTargetId: string | null;
  setDragging: (id: string | null, targetId?: string | null) => void;
  toggleCollapsed: (id: string) => void;
  movePanel: (id: string, targetId: string, placeAfter: boolean) => void;
  movePanelBy: (id: string, delta: number) => void;
}

const LayoutContext = createContext<LayoutContextValue>({
  lang: 'en',
  order: [],
  collapsed: {},
  draggingId: null,
  dropTargetId: null,
  setDragging: () => undefined,
  toggleCollapsed: () => undefined,
  movePanel: () => undefined,
  movePanelBy: () => undefined,
});

interface LayoutProviderProps {
  lang: Lang;
  order: string[];
  collapsed: CollapsedState;
  onOrderChange: (order: string[]) => void;
  onCollapsedChange: (collapsed: CollapsedState) => void;
  children: ReactNode;
}

export function LayoutProvider({
  lang,
  order,
  collapsed,
  onOrderChange,
  onCollapsedChange,
  children,
}: LayoutProviderProps) {
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);

  const setDragging = useCallback((id: string | null, targetId: string | null = null) => {
    setDraggingId(id);
    setDropTargetId(targetId);
  }, []);

  const toggleCollapsed = useCallback(
    (id: string) => onCollapsedChange({ ...collapsed, [id]: !collapsed[id] }),
    [collapsed, onCollapsedChange],
  );

  const movePanel = useCallback(
    (id: string, targetId: string, placeAfter: boolean) => {
      if (id === targetId) return;
      const without = order.filter((item) => item !== id);
      const targetIndex = without.indexOf(targetId);
      if (targetIndex < 0) return;
      without.splice(targetIndex + (placeAfter ? 1 : 0), 0, id);
      onOrderChange(without);
    },
    [onOrderChange, order],
  );

  const movePanelBy = useCallback(
    (id: string, delta: number) => {
      const from = order.indexOf(id);
      if (from < 0) return;
      const to = Math.max(0, Math.min(order.length - 1, from + delta));
      if (from === to) return;
      const next = [...order];
      const [item] = next.splice(from, 1);
      next.splice(to, 0, item);
      onOrderChange(next);
    },
    [onOrderChange, order],
  );

  const value = useMemo<LayoutContextValue>(
    () => ({
      lang,
      order,
      collapsed,
      draggingId,
      dropTargetId,
      setDragging,
      toggleCollapsed,
      movePanel,
      movePanelBy,
    }),
    [lang, collapsed, draggingId, dropTargetId, movePanel, movePanelBy, order, setDragging, toggleCollapsed],
  );

  return <LayoutContext.Provider value={value}>{children}</LayoutContext.Provider>;
}

interface LayoutPanelProps {
  id: string;
  title: ReactNode;
  subtitle?: ReactNode;
  className?: string;
  draggable?: boolean;
  children: ReactNode;
}

interface DragSession {
  pointerId: number;
  startX: number;
  startY: number;
  active: boolean;
  targetId: string | null;
  placeAfter: boolean;
}

function GripIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="9" cy="6" r="1.35" />
      <circle cx="15" cy="6" r="1.35" />
      <circle cx="9" cy="12" r="1.35" />
      <circle cx="15" cy="12" r="1.35" />
      <circle cx="9" cy="18" r="1.35" />
      <circle cx="15" cy="18" r="1.35" />
    </svg>
  );
}

function ChevronIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

export default function LayoutPanel({
  id,
  title,
  subtitle,
  className = '',
  draggable = false,
  children,
}: LayoutPanelProps) {
  const layout = useContext(LayoutContext);
  const panelRef = useRef<HTMLElement | null>(null);
  const dragRef = useRef<DragSession | null>(null);
  const isCollapsed = Boolean(layout.collapsed[id]);
  const isDragging = layout.draggingId === id;
  const isDropTarget = layout.dropTargetId === id && layout.draggingId !== id;
  const contentId = `panel-content-${id}`;

  const finishDrag = useCallback(
    (commit: boolean) => {
      const session = dragRef.current;
      const panel = panelRef.current;
      if (panel) {
        panel.style.transform = '';
        panel.style.zIndex = '';
      }
      document.body.classList.remove('panel-dragging');
      dragRef.current = null;
      layout.setDragging(null, null);
      if (commit && session?.active && session.targetId) {
        layout.movePanel(id, session.targetId, session.placeAfter);
      }
    },
    [id, layout],
  );

  const findDropTarget = useCallback(
    (clientX: number, clientY: number) => {
      const candidates = Array.from(
        document.querySelectorAll<HTMLElement>('[data-draggable-panel="true"]'),
      ).filter((element) => element.dataset.layoutId !== id);

      let best: { id: string; placeAfter: boolean; score: number } | null = null;
      for (const element of candidates) {
        const rect = element.getBoundingClientRect();
        const inside =
          clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom;
        const centerX = rect.left + rect.width / 2;
        const centerY = rect.top + rect.height / 2;
        const distance = Math.hypot(clientX - centerX, clientY - centerY);
        const score = inside ? -100000 - distance : distance;
        if (!best || score < best.score) {
          const mostlyVertical = Math.abs(clientY - centerY) > Math.abs(clientX - centerX);
          best = {
            id: element.dataset.layoutId ?? '',
            placeAfter: mostlyVertical ? clientY > centerY : clientX > centerX,
            score,
          };
        }
      }
      return best?.id ? best : null;
    },
    [id],
  );

  const onPointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    if (!draggable || (event.pointerType === 'mouse' && event.button !== 0)) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      active: false,
      targetId: null,
      placeAfter: false,
    };
  };

  const onPointerMove = (event: PointerEvent<HTMLButtonElement>) => {
    const session = dragRef.current;
    const panel = panelRef.current;
    if (!session || session.pointerId !== event.pointerId || !panel) return;
    const dx = event.clientX - session.startX;
    const dy = event.clientY - session.startY;
    if (!session.active && Math.hypot(dx, dy) < 5) return;

    if (!session.active) {
      session.active = true;
      document.body.classList.add('panel-dragging');
      layout.setDragging(id, null);
    }

    panel.style.transform = `translate3d(${dx}px, ${dy}px, 0) scale(1.018)`;
    panel.style.zIndex = '60';
    const target = findDropTarget(event.clientX, event.clientY);
    session.targetId = target?.id ?? null;
    session.placeAfter = target?.placeAfter ?? false;
    layout.setDragging(id, session.targetId);
  };

  const onPointerUp = (event: PointerEvent<HTMLButtonElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    finishDrag(true);
  };

  const onPointerCancel = (event: PointerEvent<HTMLButtonElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    finishDrag(false);
  };

  const onHandleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!draggable) return;
    const moves: Record<string, number> = {
      ArrowLeft: -1,
      ArrowUp: -1,
      ArrowRight: 1,
      ArrowDown: 1,
    };
    if (event.key in moves) {
      event.preventDefault();
      layout.movePanelBy(id, moves[event.key]);
    } else if (event.key === 'Home') {
      event.preventDefault();
      layout.movePanelBy(id, -layout.order.length);
    } else if (event.key === 'End') {
      event.preventDefault();
      layout.movePanelBy(id, layout.order.length);
    }
  };

  return (
    <section
      ref={panelRef}
      data-layout-id={id}
      data-draggable-panel={draggable ? 'true' : undefined}
      className={`${className} layout-panel${isCollapsed ? ' is-collapsed' : ''}${isDragging ? ' is-dragging' : ''}${isDropTarget ? ' is-drop-target' : ''}`}
    >
      <div className="panel-header">
        {draggable && (
          <button
            type="button"
            className="drag-handle"
            aria-label={pick(`Drag to reorder: ${typeof title === 'string' ? title : id}. Arrow keys also move it.`, `拖动排序：${typeof title === 'string' ? title : id}。也可以用方向键移动。`)}
            title={pick('Hold and drag to reorder', '按住拖动排序')}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerCancel}
            onKeyDown={onHandleKeyDown}
          >
            <GripIcon />
          </button>
        )}
        <div className="panel-title">
          <h3>{title}</h3>
          {subtitle && <small>{subtitle}</small>}
        </div>
        <button
          type="button"
          className="collapse-button"
          aria-label={pick(`${isCollapsed ? 'Expand' : 'Collapse'} ${typeof title === 'string' ? title : ''}`, `${isCollapsed ? '展开' : '折叠'}${typeof title === 'string' ? title : ''}`)}
          aria-expanded={!isCollapsed}
          aria-controls={contentId}
          title={isCollapsed ? pick('Expand', '展开') : pick('Collapse', '折叠')}
          onClick={() => layout.toggleCollapsed(id)}
        >
          <ChevronIcon />
        </button>
      </div>
      <div id={contentId} className="panel-content" hidden={isCollapsed}>
        {children}
      </div>
    </section>
  );
}
