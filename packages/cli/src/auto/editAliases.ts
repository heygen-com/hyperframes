// Which objects may be one another, and what is written into each: a sink reading a property of an object reads what
// any name holding that object, directly or inside another, wrote there.

export const ANY = "*";
/** An element: an index, never a named property such as a method. */
export const ITEM = "#";
export const step = (name: string | null): string =>
  name === null ? ANY : /^\d+$/.test(name) ? ITEM : name;
type Path = readonly string[];
/** A path longer than this is cut, which only widens what it meets: an object that holds itself nests without end. */
const DEPTH = 4;
/** Past this many steps a read gives up, and the script that made it is judged whole. */
const STEPS = 5_000;

export interface Named<M extends object> {
  map: M;
  name: string;
}

export interface Place<M extends object> extends Named<M> {
  from: Path;
  at: Path;
}

const meets = (a: Path, b: Path): boolean =>
  a.every((one, i) => i >= b.length || one === b[i] || one === ANY || b[i] === ANY);

const cut = (path: Path): Path => path.slice(0, DEPTH);

export function below<M extends object>(place: Place<M>, key: string): Place<M> | null {
  if (!place.at.length) return { ...place, from: cut([...place.from, key]) };
  return meets(place.at.slice(0, 1), [key]) ? { ...place, at: place.at.slice(1) } : null;
}

export const inside = <M extends object>(place: Place<M>, key: string): Place<M> => ({
  ...place,
  at: cut([key, ...place.at]),
});

/** A spread copy's properties are its own: a write into the copy is not a write into the original. */
export const spread = <M extends object>(place: Place<M>, key: string): Place<M> =>
  place.at.length ? place : { ...place, from: cut([...place.from, key]), at: [key] };

interface Edge<M extends object> extends Named<M> {
  from: Path;
  at: Path;
}

type Step<M extends object> = [Named<M>, Path, Path];

function across<M extends object>(edge: Edge<M>, base: Path, rest: Path): Step<M> {
  if (edge.from.length <= base.length)
    return [edge, cut([...edge.at, ...base.slice(edge.from.length)]), rest];
  return [edge, edge.at, [...base, ...rest].slice(edge.from.length)];
}

const itemStep = (one: string) => one === ITEM || one === ANY;
export const allItems = (path: Path): boolean => path.every(itemStep);

function underMeets(from: Path, key: string, full: Path): boolean {
  if (!meets(from, full)) return false;
  const rest = full.slice(from.length);
  return allItems(rest) || (allItems(rest.slice(0, -1)) && meets(rest.slice(-1), [key]));
}

export function addTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

export class Aliases<M extends object, S> {
  private edges = new WeakMap<M, Map<string, Edge<M>[]>>();
  private written = new WeakMap<M, Map<string, [Path, S][]>>();
  private underItems = new WeakMap<M, Map<string, [Path, string, S][]>>();
  private ids = new WeakMap<M, number>();
  private count = 0;
  private known = new Map<string, S[] | null>();

  private of<V>(maps: WeakMap<M, Map<string, V[]>>, named: Named<M>): Map<string, V[]> {
    const map = maps.get(named.map) ?? new Map<string, V[]>();
    maps.set(named.map, map);
    return map;
  }

  private key(named: Named<M>, path: Path): string {
    const id = this.ids.get(named.map) ?? this.count++;
    this.ids.set(named.map, id);
    return `${id} ${named.name} ${path.join(".")}`;
  }

  hold(place: Place<M>, named: Named<M>, path: Path = []): void {
    const edge = { ...named, from: place.from, at: cut([...path, ...place.at]) };
    addTo(this.of(this.edges, place), place.name, edge);
  }

  /** Writing over the property that holds an object puts another object there and leaves the first as it was. */
  write(object: Place<M>, path: Path, source: S, held: Place<M>[] = []): void {
    if (object.at.length >= path.length || !meets(object.at, path)) return;
    const at = cut([...object.from, ...path.slice(object.at.length)]);
    addTo(this.of(this.written, object), object.name, [at, source]);
    for (const one of held) this.hold(one, object, at);
  }

  writeUnderItems(object: Place<M>, key: string, source: S): void {
    if (allItems(object.at))
      addTo(this.of(this.underItems, object), object.name, [object.from, key, source]);
  }

  /** What any name that may hold the object, whole or inside another, wrote into it. */
  read(named: Named<M>, path: Path): S[] | null {
    const start = this.key(named, path);
    if (!this.known.has(start)) this.known.set(start, this.walk(named, path));
    return this.known.get(start) ?? null;
  }

  private filed<V>(maps: WeakMap<M, Map<string, V[]>>, one: Named<M>): V[] {
    return maps.get(one.map)?.get(one.name) ?? [];
  }

  private writtenAt(one: Named<M>, base: Path, full: Path): S[] {
    const under = this.filed(this.underItems, one).filter(([from, key]) =>
      underMeets(from, key, full),
    );
    return this.filed(this.written, one)
      .filter(([into]) => into.length > base.length && meets(full, into))
      .map(([, source]) => source)
      .concat(under.map(([, , source]) => source));
  }

  private walk(named: Named<M>, path: Path): S[] | null {
    const out: S[] = [];
    const seen = new Set<string>();
    const queue: Step<M>[] = [[named, [], path]];
    for (let next = queue.pop(); next; next = queue.pop()) {
      const [one, base, rest] = next;
      const key = `${this.key(one, base)} ${rest.join(".")}`;
      if (seen.has(key)) continue;
      if (seen.add(key).size > STEPS) return null;
      const full = [...base, ...rest];
      out.push(...this.writtenAt(one, base, full));
      for (const edge of this.filed(this.edges, one))
        if (meets(edge.from, full)) queue.push(across(edge, base, rest));
    }
    return out;
  }
}
