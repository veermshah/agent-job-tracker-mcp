"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition, type DragEvent } from "react";
import { STAGE_LABELS, type Board, type BoardCard, type BoardColumn } from "@/lib/board-shared";
import type { Stage } from "@/lib/stages";
import { moveApplication } from "./actions";
import styles from "./board.module.css";

const ALL_STAGES = Object.keys(STAGE_LABELS) as Stage[];
const DRAG_TYPE = "application/x-board-card";

const ago = (days: number) => (days <= 0 ? "Active today" : days === 1 ? "1 day ago" : `${days} days ago`);

/** Moves a card between columns in local state (optimistic update), keeping counts in sync. */
function relocate(columns: BoardColumn[], id: string, to: Stage): BoardColumn[] {
  let card: BoardCard | undefined;
  const without = columns.map((c) => {
    const hit = c.cards.find((k) => k.id === id);
    if (!hit) return c;
    card = hit;
    const cards = c.cards.filter((k) => k.id !== id);
    return { ...c, cards, count: cards.length };
  });
  if (!card) return columns;
  const moved: BoardCard = { ...card, stage: to, daysSinceActivity: 0 };
  return without.map((c) => (c.stage === to ? { ...c, cards: [moved, ...c.cards], count: c.count + 1 } : c));
}

export function BoardView({ board, embedded = false, detailHref }: { board: Board; email?: string; embedded?: boolean; detailHref?: (id: string) => string }) {
  const router = useRouter();
  const [columns, setColumns] = useState(board.columns);
  const [showClosed, setShowClosed] = useState(false);
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<Stage | null>(null);
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [, startTransition] = useTransition();

  // Fresh server data (after router.refresh) replaces the optimistic state.
  useEffect(() => setColumns(board.columns), [board.columns]);

  const stageOf = (id: string) => columns.find((c) => c.cards.some((k) => k.id === id))?.stage;

  function move(id: string, to: Stage) {
    const from = stageOf(id);
    if (!from || from === to) return;
    setError(null);
    setColumns((cols) => relocate(cols, id, to));
    setPending((p) => new Set(p).add(id));
    startTransition(async () => {
      const r = await moveApplication(id, to).catch(() => ({ ok: false as const, error: "network", message: "Couldn't reach the server. Try again." }));
      setPending((p) => {
        const next = new Set(p);
        next.delete(id);
        return next;
      });
      if (!r.ok) {
        setColumns((cols) => relocate(cols, id, from));
        setError(r.message);
        if (r.error === "signed_out") router.refresh();
        return;
      }
      router.refresh();
    });
  }

  const onDragOver = (stage: Stage) => (e: DragEvent) => {
    if (!dragging) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    if (over !== stage) setOver(stage);
  };
  const onDrop = (stage: Stage) => (e: DragEvent) => {
    e.preventDefault();
    const id = e.dataTransfer.getData(DRAG_TYPE) || dragging;
    setOver(null);
    setDragging(null);
    if (id) move(id, stage);
  };

  const visible = columns.filter((c) => !c.closed || showClosed);
  const closedCount = columns.filter((c) => c.closed).reduce((n, c) => n + c.count, 0);
  const openCount = columns.filter((c) => !c.closed && c.stage !== "accepted").reduce((n, c) => n + c.count, 0);

  const Tag = embedded ? "div" : "main";
  return (
    <Tag className={embedded ? styles.embeddedBoard : styles.page}>
      {embedded ? (
        <div className={styles.kanbanBar}>
          <span className={styles.stat}>
            <strong>{openCount}</strong> open
          </span>
          <button type="button" className={styles.toggle} aria-pressed={showClosed} onClick={() => setShowClosed((v) => !v)}>
            {showClosed ? "Hide closed" : "Show closed"} <span className={styles.pill}>{closedCount}</span>
          </button>
        </div>
      ) : null}

      <p className={styles.toast} role="status" aria-live="polite">
        {error}
      </p>

      <div className={styles.board}>
        {visible.map((col) => (
          <section
            key={col.stage}
            aria-label={`${col.label}, ${col.count} applications`}
            className={`${styles.column} ${col.closed ? styles.closedColumn : ""} ${over === col.stage ? styles.dropTarget : ""}`}
            onDragOver={onDragOver(col.stage)}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver((s) => (s === col.stage ? null : s));
            }}
            onDrop={onDrop(col.stage)}
          >
            <h2 className={styles.columnHeader}>
              <span className={`${styles.dot} ${styles[`dot_${col.stage}`] ?? ""}`} aria-hidden />
              {col.label}
              <span className={styles.count}>{col.count}</span>
            </h2>
            <div className={styles.cards}>
              {col.cards.length === 0 && <p className={styles.empty}>Nothing here</p>}
              {col.cards.map((card) => (
                <Card
                  key={card.id}
                  card={card}
                  pending={pending.has(card.id)}
                  dragging={dragging === card.id}
                  onDragStart={(e) => {
                    e.dataTransfer.setData(DRAG_TYPE, card.id);
                    e.dataTransfer.effectAllowed = "move";
                    setDragging(card.id);
                  }}
                  onDragEnd={() => {
                    setDragging(null);
                    setOver(null);
                  }}
                  onMove={(to) => move(card.id, to)}
                  detailHref={detailHref?.(card.id)}
                />
              ))}
            </div>
          </section>
        ))}
      </div>
    </Tag>
  );
}

function Card({
  card,
  pending,
  dragging,
  onDragStart,
  onDragEnd,
  onMove,
  detailHref,
}: {
  card: BoardCard;
  pending: boolean;
  dragging: boolean;
  onDragStart: (e: DragEvent) => void;
  onDragEnd: () => void;
  onMove: (to: Stage) => void;
  detailHref?: string;
}) {
  const stale = card.daysSinceActivity >= 14 && !["accepted", "rejected", "withdrawn"].includes(card.stage);
  return (
    <article className={`${styles.card} ${dragging ? styles.dragging : ""} ${pending ? styles.pending : ""}`} draggable onDragStart={onDragStart} onDragEnd={onDragEnd} aria-busy={pending}>
      <div className={styles.cardTop}>
        {detailHref ? (
          <a className={`${styles.company} ${styles.cardLink}`} href={detailHref}>
            {card.company}
          </a>
        ) : (
          <span className={styles.company}>{card.company}</span>
        )}
        {card.priority === 1 && (
          <span className={styles.dream} title="Dream job">
            Dream
          </span>
        )}
      </div>
      <p className={styles.role}>{card.title}</p>
      <p className={styles.meta}>
        <span className={stale ? styles.stale : undefined}>{ago(card.daysSinceActivity)}</span>
        {card.resume && (
          <a className={styles.link} href={`/board/resumes/${card.resume.id}`} title="Best stored resume, ATS score">
            ATS {card.resume.score}
          </a>
        )}
      </p>
      {card.next && (
        <p className={`${styles.due} ${card.next.overdue ? styles.overdue : ""}`}>
          <span>{card.next.label}</span>
          <time dateTime={card.next.at}>{card.next.when}</time>
        </p>
      )}
      <label className={styles.moveRow}>
        <span className="sr-only">Move {card.company} to</span>
        <select className={styles.select} value={card.stage} disabled={pending} onChange={(e) => onMove(e.target.value as Stage)} aria-label={`Stage for ${card.company}`}>
          {ALL_STAGES.map((s) => (
            <option key={s} value={s}>
              {STAGE_LABELS[s]}
            </option>
          ))}
        </select>
      </label>
    </article>
  );
}
