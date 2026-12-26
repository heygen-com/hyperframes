type SelectionHandler = (ids: string[]) => void;

/** The preview adapters' selection: `select` replaces it (or adds, when additive) and tells every listener. */
export function createPreviewSelection(): {
  select(ids: string[], opts?: { additive?: boolean }): void;
  on(event: "selection", handler: SelectionHandler): () => void;
} {
  let selection: string[] = [];
  let handlers: SelectionHandler[] = [];
  return {
    select(ids, opts) {
      selection = opts?.additive ? [...new Set([...selection, ...ids])] : [...ids];
      for (const handler of handlers) handler([...selection]);
    },
    on(event, handler) {
      if (event !== "selection") return () => {};
      handlers.push(handler);
      return () => {
        handlers = handlers.filter((h) => h !== handler);
      };
    },
  };
}
