import { useEffect, useRef, type ReactNode } from 'react';

const paths = {
  "sort": "M3 6h12M3 11h8M3 16h5M17 10v10m-4-4 4 4 4-4",
  "folder": "M3 6a2 2 0 0 1 2-2h5l2 3h7q2 0 2 2v9q0 2-2 2H5q-2 0-2-2z",
  "grid": "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  "plus": "M12 4v16M4 12h16",
  "more": "M5 12h.1M12 12h.1M19 12h.1",
  "down": "M6 9l6 6 6-6",
  "search": "M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0M15.5 15.5l5.5 5.5",
  "filter": "M3 7h3m4 0h11M3 17h11m4 0h3 M10 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0M18 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
  "eye": "M2 12q10-16 20 0-10 16-20 0M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0",
  "checkcircle": "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M8 12l3 3 5-6",
  "right": "M9 6l6 6-6 6",
  "code": "M8 6l-6 6 6 6M16 6l6 6-6 6M14 4l-4 16",
  "diff": "M5 3h10l4 4v14H5z M9 10h6M12 7v6M9 17h6",
  "panel": "M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1 M9 4v16",
  "monitor": "M4 4h16q2 0 2 2v9q0 2-2 2H4q-2 0-2-2V6q0-2 2-2M12 17v4m-4 0h8",
  "phone": "M7 2h10q1 0 1 1v18q0 1-1 1H7q-1 0-1-1V3q0-1 1-1M11 19h2",
  "undo": "M4 5v6h6M4 11q5-7 11-5t5 8q-1 6-8 6",
  "back": "M20 12H4m7-7-7 7 7 7",
  "refresh": "M20 11a8 8 0 1 0-1.7 6M20 4v7h-7",
};

export function StudioIcon({ name, size = 16 }: { name: keyof typeof paths; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={paths[name]} />
    </svg>
  );
}

interface MenuProps {
  label: string;
  trigger: ReactNode;
  children: ReactNode;
  className?: string;
  keepOpen?: boolean;
}

export function StudioMenu({ label, trigger, children, className = '', keepOpen }: MenuProps) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const node = ref.current!;
    const outside = (event: Event) => {
      if (node.open && !node.contains(event.target as Node)) node.open = false;
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
    };
  }, []);
  return (
    <details className={'st-menu ' + className} ref={ref} onKeyDown={(event) => {
      if (event.key === 'Escape') {
        event.currentTarget.open = false;
        event.currentTarget.querySelector('summary')?.focus();
      }
    }}>
      <summary aria-label={label} title={label}>{trigger}</summary>
      <div className="st-menu-body" onClick={(event) => {
        if (!keepOpen && (event.target as Element).closest('button') && ref.current) ref.current.open = false;
      }}>
        {children}
      </div>
    </details>
  );
}

export function StudioDialog({ label, children, onClose }: {
  label: string;
  children: ReactNode;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    if (dialog.showModal) dialog.showModal();
    else dialog.open = true;
    return () => dialog.close?.();
  }, []);
  return (
    <dialog ref={ref} aria-label={label} className="st-preview-dialog" onCancel={onClose}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      {children}
    </dialog>
  );
}
