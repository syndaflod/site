"use client";

import { createContext, useContext, useEffect, useRef, useState, useTransition, type ReactNode } from "react";
import { deleteItems } from "./actions";

type Item = { kind: "file" | "track"; id: string };
const keyOf = (item: Item) => `${item.kind}:${item.id}`;

type Selection = {
  selecting: boolean;
  selected: Set<string>;
  toggle: (item: Item, range: boolean) => void;
};

const SelectionContext = createContext<Selection>({ selecting: false, selected: new Set(), toggle: () => {} });

// The /view grid's select mode: tiles toggle instead of opening, and the bar deletes what's picked.
// `items` is the grid's order, for shift-click ranges and "todos".
export function SelectionProvider({ items, children }: { items: Item[]; children: ReactNode }) {
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const anchor = useRef<string | null>(null);
  const order = items.map(keyOf);

  // Items deleted elsewhere drop out of the selection when the grid refreshes.
  const live = new Set(order);
  const picked = [...selected].filter((key) => live.has(key));

  const stop = () => {
    setSelecting(false);
    setSelected(new Set());
    setError(null);
    anchor.current = null;
  };

  useEffect(() => {
    if (!selecting) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") stop();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selecting]);

  const toggle = (item: Item, range: boolean) => {
    const key = keyOf(item);
    setSelected((current) => {
      const next = new Set(current);
      const from = anchor.current ? order.indexOf(anchor.current) : -1;
      if (range && from !== -1) {
        const to = order.indexOf(key);
        const [start, end] = from < to ? [from, to] : [to, from];
        for (const each of order.slice(start, end + 1)) next.add(each);
      } else if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
    anchor.current = key;
  };

  const remove = () => {
    const count = picked.length;
    if (!count || !window.confirm(`apagar ${count} ${count === 1 ? "item" : "itens"}? não dá para desfazer.`)) return;
    const chosen = picked.map((key) => {
      const [kind, id] = key.split(":");
      return { kind: kind as Item["kind"], id };
    });
    setError(null);
    startTransition(async () => {
      try {
        await deleteItems(chosen);
        stop();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "erro ao apagar.");
      }
    });
  };

  const allPicked = picked.length === order.length;

  return (
    <SelectionContext.Provider value={{ selecting, selected: new Set(picked), toggle }}>
      <div className="select-bar">
        {selecting ? (
          <>
            <span className="cli-dim" role="status">
              {picked.length} {picked.length === 1 ? "selecionado" : "selecionados"}
            </span>
            <button
              type="button"
              className="cli-button"
              onClick={() => setSelected(allPicked ? new Set() : new Set(order))}
            >
              {allPicked ? "nenhum" : "todos"}
            </button>
            <button
              type="button"
              className="cli-button is-danger"
              disabled={pending || picked.length === 0}
              aria-busy={pending || undefined}
              onClick={remove}
            >
              apagar
            </button>
            <button type="button" className="cli-button" disabled={pending} onClick={stop}>
              cancelar
            </button>
            {error && <span className="select-bar-error">{error}</span>}
          </>
        ) : (
          <button type="button" className="cli-button" onClick={() => setSelecting(true)}>
            selecionar
          </button>
        )}
      </div>
      {children}
    </SelectionContext.Provider>
  );
}

// One grid tile. In select mode a click (or Enter on its link) picks it instead of opening it.
export function SelectableTile({ item, children }: { item: Item; children: ReactNode }) {
  const { selecting, selected, toggle } = useContext(SelectionContext);
  const isSelected = selected.has(keyOf(item));

  return (
    <li
      className={selecting ? `is-selecting${isSelected ? " is-selected" : ""}` : undefined}
      onClickCapture={(event) => {
        if (!selecting) return;
        event.preventDefault();
        event.stopPropagation();
        toggle(item, event.shiftKey);
      }}
    >
      {selecting && (
        <span className="select-check" aria-hidden="true">
          {isSelected ? "✓" : ""}
        </span>
      )}
      {selecting && <span className="sr-only">{isSelected ? "selecionado" : "não selecionado"}</span>}
      {children}
    </li>
  );
}
