import parseSearchTokens from './parseSearchTokens.ts';

type QueryCallback<T> = (
  value: string,
  results: ReadonlyArray<TypeaheadDataSourceEntry<T>>,
) => void;
type QueryHandler = (value: string) => void;

const QUERY_DELAY = 100;
const PREFIX_LENGTH = 3;

// All prefixes of an entry share a slot. Clearing it releases the old entry
// immediately without having to find and splice it out of each array.
type Slot<T> = { entry: TypeaheadDataSourceEntry<T> | null };
type RankedTokens<T> = Array<Array<[token: string, slot: Slot<T>]>>;
type Buckets<T> = Map<number | string, { removed: number; slots: Array<Slot<T>> }>;

export class TypeaheadDataSource<T> {
  private listeners = new Set<() => void>();
  private revision = 0;

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      this.cancelPendingQuery();
    };
  };

  readonly getSnapshot = () => this.revision;

  private cancelPendingQuery() {
    if (!this.listeners.size && !this.queryCallbacks.size && this.pendingQuery !== null) {
      clearTimeout(this.pendingQuery);
      this.pendingQuery = null;
    }
  }

  private pendingQuery: ReturnType<typeof setTimeout> | null = null;
  private queryCallbacks = new Set<QueryCallback<T>>();
  private mostRecentQuery = '';
  private entries = new Map<string, Slot<T>>();
  private entryBuckets: Buckets<T> = new Map();
  private keywordBuckets: Buckets<T> = new Map();
  private previousQueries = new Set<string>();

  constructor(
    private readonly queryHandler: QueryHandler | null = null,
    private readonly maxResults = 10,
  ) {}

  addEntries(entries: ReadonlyArray<TypeaheadDataSourceEntry<T>>) {
    const byLength: Array<RankedTokens<T>> = [];
    const size = this.entries.size;
    for (const entry of entries) {
      if (this.entries.has(entry.value)) {
        continue;
      }
      const slot = { entry };
      this.entries.set(entry.value, slot);

      // A label's first word with a given initial ranks all its prefixes,
      // including those from later words and aliases with that initial.
      const group = (byLength[entry.tokens.length] ??= []);
      const positions = new Map<number, number>();
      for (const [index, token] of entry.tokens.entries()) {
        const initial = token.codePointAt(0)!;
        const rank = positions.get(initial) ?? index;
        positions.set(initial, rank);
        (group[rank] ??= []).push([token, slot]);
      }
      for (const token of entry.keywordTokens) {
        const rank = positions.get(token.codePointAt(0)!);
        if (rank === undefined) {
          insertToken(this.keywordBuckets, token, slot);
        } else {
          group[rank].push([token, slot]);
        }
      }
    }

    // Visit the groups in order of word count, then word position.
    byLength.forEach((group) => {
      group.forEach((pairs) => {
        for (const [token, slot] of pairs) {
          insertToken(this.entryBuckets, token, slot);
        }
      });
    });

    if (this.entries.size !== size) {
      this.revision++;
      for (const listener of this.listeners) {
        listener();
      }
    }
    this.query(this.mostRecentQuery);
  }

  updateEntry(entry: TypeaheadDataSourceEntry<T>) {
    const slot = this.entries.get(entry.value);
    if (slot?.entry) {
      const previous = slot.entry;
      this.entries.delete(entry.value);
      slot.entry = null;

      // Count each affected bucket once, including aliases ranked with the label.
      const labels = new Set<number | string>();
      const keywords = new Set<number | string>();
      for (const token of previous.tokens) {
        labels.add(token.codePointAt(0)!).add(bucketKey(token));
      }
      for (const token of previous.keywordTokens) {
        const initial = token.codePointAt(0)!;
        (labels.has(initial) ? labels : keywords).add(initial).add(bucketKey(token));
      }
      removeEntry(this.entryBuckets, labels);
      removeEntry(this.keywordBuckets, keywords);
    }
    this.addEntries([entry]);
  }

  query(value: string) {
    if (this.pendingQuery !== null) {
      clearTimeout(this.pendingQuery);
      this.pendingQuery = null;
    }

    this.mostRecentQuery = value;
    if (!this.queryCallbacks.size && (!this.listeners.size || !this.queryHandler)) {
      return;
    }

    const tokens = parseSearchTokens(value);
    const results = this.findMatches(tokens);
    for (const callback of this.queryCallbacks) {
      callback(value, results);
    }

    const query = value.trim();
    if (
      this.maxResults > 0 &&
      tokens.length &&
      this.queryHandler &&
      results.length < this.maxResults &&
      !this.previousQueries.has(query)
    ) {
      this.pendingQuery = setTimeout(() => {
        this.pendingQuery = null;
        this.previousQueries.add(query);
        this.queryHandler?.(query);
      }, QUERY_DELAY);
    }
  }

  getQueryResults(value: string): ReadonlyArray<TypeaheadDataSourceEntry<T>> {
    return this.findMatches(parseSearchTokens(value));
  }

  private findMatches(query: ReadonlyArray<string>) {
    const results: Array<TypeaheadDataSourceEntry<T>> = [];
    if (!query.length || this.maxResults <= 0) {
      return results;
    }

    // Reject an impossible later word before walking a popular first prefix.
    for (let i = 1; i < query.length; i++) {
      const key = bucketKey(query[i]);
      if (!this.entryBuckets.has(key) && !this.keywordBuckets.has(key)) {
        return results;
      }
    }
    const key = bucketKey(query[0]);
    const labels = this.entryBuckets.get(key);
    const fallback: Array<TypeaheadDataSourceEntry<T>> = [];
    if (labels) {
      for (const { entry } of labels.slots) {
        if (!entry) {
          continue;
        }
        const matched = matchTokens(query, entry.tokens, 0);
        if (matched === query.length) {
          results.push(entry);
          if (results.length === this.maxResults) {
            return results;
          }
        } else if (
          entry.keywordTokens.length &&
          fallback.length !== this.maxResults &&
          matchTokens(query, entry.keywordTokens, matched) === query.length
        ) {
          fallback.push(entry);
        }
      }
    }

    // Label matches outrank matches that need aliases, even from earlier batches.
    for (const entry of fallback) {
      results.push(entry);
      if (results.length === this.maxResults) {
        return results;
      }
    }
    const keywords = this.keywordBuckets.get(key);
    if (keywords) {
      for (const { entry } of keywords.slots) {
        if (!entry) {
          continue;
        }
        if (matchTokens(query, entry.keywordTokens, 0) === query.length) {
          results.push(entry);
          if (results.length === this.maxResults) {
            break;
          }
        }
      }
    }
    return results;
  }

  addQueryCallback(callback: QueryCallback<T>) {
    this.queryCallbacks.add(callback);
  }

  removeQueryCallback(callback: QueryCallback<T>) {
    this.queryCallbacks.delete(callback);
    this.cancelPendingQuery();
  }

  clearQueryCache() {
    this.previousQueries.clear();
  }
}

// Short queries use the initial code point. Longer ones share a fixed-width
// prefix to bound index size. startsWith verifies the full token in both cases.
function bucketKey(token: string) {
  return token.length >= PREFIX_LENGTH ? token.slice(0, PREFIX_LENGTH) : token.codePointAt(0)!;
}

function insertToken<T>(buckets: Buckets<T>, token: string, slot: Slot<T>) {
  insertEntry(buckets, token.codePointAt(0)!, slot);
  if (token.length >= PREFIX_LENGTH) {
    insertEntry(buckets, bucketKey(token), slot);
  }
}

function insertEntry<T>(buckets: Buckets<T>, key: number | string, slot: Slot<T>) {
  const bucket = buckets.get(key);
  if (!bucket) {
    buckets.set(key, { removed: 0, slots: [slot] });
  } else if (bucket.slots.at(-1) !== slot) {
    // Repeated initials and prefixes for one entry are consecutive at its rank.
    bucket.slots.push(slot);
  }
}

// Compact once a quarter of a bucket is empty to amortize the scan across updates.
function removeEntry<T>(buckets: Buckets<T>, keys: Set<number | string>) {
  for (const key of keys) {
    const bucket = buckets.get(key)!;
    bucket.removed++;
    if (bucket.removed === bucket.slots.length) {
      buckets.delete(key);
    } else if (bucket.removed * 4 >= bucket.slots.length) {
      bucket.slots = bucket.slots.filter((slot) => slot.entry);
      bucket.removed = 0;
    }
  }
}

function matchTokens(query: ReadonlyArray<string>, tokens: ReadonlyArray<string>, matched: number) {
  for (const token of tokens) {
    if (token.startsWith(query[matched]) && ++matched === query.length) {
      break;
    }
  }
  return matched;
}

export class TypeaheadDataSourceEntry<T> {
  public readonly tokens: ReadonlyArray<string>;
  public readonly keywordTokens: ReadonlyArray<string>;

  constructor(
    public readonly text: string,
    public readonly value: string,
    public readonly data: T,
    keywords: ReadonlyArray<string> = [],
  ) {
    this.tokens = parseSearchTokens(text);
    this.keywordTokens =
      keywords.length === 0
        ? []
        : keywords.length === 1
          ? parseSearchTokens(keywords[0])
          : keywords.flatMap(parseSearchTokens);
  }
}
