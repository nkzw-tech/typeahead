import assert from 'node:assert/strict';
import { cpus } from 'node:os';
import { performance } from 'node:perf_hooks';

const {
  parseSearchTokens,
  TypeaheadDataSource,
  TypeaheadDataSourceEntry,
}: typeof import('../src/core.ts') = await import(new URL('../lib/core.mjs', import.meta.url).href);

const size = Number(process.argv[2] ?? 10_000);
assert(Number.isSafeInteger(size) && size > 0, 'Expected a positive entry count.');
const first = 'Olivia Alex Chris Amelia Noah Leo César Sofia Mia 李 Zoë Ali'.split(' ');
const last = 'Chen Carter Silva Miller Costa Anderson Baker Smith García 王 Tanaka Singh Kim'.split(
  ' ',
);
const makePeople = () =>
  Array.from({ length: size }, (_, index) => {
    const name = first[index % first.length];
    const surname = last[index % last.length];
    const id = String(index);
    return { alias: name[0] + surname + id, id, text: name + ' ' + surname };
  });
const makeEntries = (data = people) =>
  data.map(({ alias, id, text }) => new TypeaheadDataSourceEntry(text, id, null, [alias]));
const people = makePeople();
const entries = makeEntries();
function buildIndex(data = entries) {
  const source = new TypeaheadDataSource<null>();
  source.addEntries(data);
  return source;
}

// Use a fresh dataset and collect outside the timed samples. Keep the input
// array alive across the index measurement, then release it for the total.
function measureHeap(gc: () => void) {
  const heap = () => {
    gc();
    return process.memoryUsage().heapUsed;
  };
  function measureIndex() {
    const data = makeEntries(makePeople());
    const created = heap();
    const source = buildIndex(data);
    const index = heap() - created;
    assert.equal(data.length, size);
    return { index, source };
  }
  const before = heap();
  const { index, source } = measureIndex();
  const total = heap() - before;
  assert.equal(source.getSnapshot(), 1);
  return { index, total };
}

let checksum = 0;
function measure(label: string, run: () => number, operations = 1) {
  // Time batches so even the fastest lookups exceed the timer resolution.
  const samples = [];
  for (let sample = 0; sample < 12; sample++) {
    const start = performance.now();
    let count = 0;
    let elapsed;
    do {
      checksum += run();
      count++;
      elapsed = performance.now() - start;
    } while (elapsed < 15);
    if (sample >= 3) {
      samples.push((elapsed * 1000) / (count * operations));
    }
  }
  report(label, samples);
}

function report(label: string, samples: Array<number>) {
  samples.sort((a, b) => a - b);
  process.stdout.write(
    `${label.padEnd(24)} ${samples[Math.floor(samples.length / 2)].toFixed(3).padStart(12)} µs/op\n`,
  );
}

process.stdout.write(
  `${process.version} · ${cpus()[0].model} · ${size} entries · median of 9 samples\n`,
);
const mib = (bytes: number) => (bytes / 1024 ** 2).toFixed(2);
if (globalThis.gc) {
  const { index, total } = measureHeap(globalThis.gc);
  process.stdout.write(
    `Retained heap (approx.)  ${mib(index)} MiB index · ${mib(total)} MiB including entries\n`,
  );
}
for (const [label, inputs] of [
  ['ASCII text', ["Alex O'Connor", 'Christopher Chen', 'Alice Baker-Smith']],
  ['Unicode', ['César García', 'Straße Café 東京', '가나다 𠮷野家']],
] as const) {
  measure(
    'Tokenize ' + label,
    () => {
      let tokens = 0;
      for (const input of inputs) {
        tokens += parseSearchTokens(input).length;
      }
      return tokens;
    },
    inputs.length,
  );
}
measure('Create all entries', () => makeEntries().length);
measure('Index all entries', () => buildIndex().getSnapshot());
measure('Create and index all', () => buildIndex(makeEntries()).getSnapshot());

// Time only the first query on a fresh index. Every label shares this prefix.
const skewed = people.map(({ id }) => new TypeaheadDataSourceEntry('Alex Smith ' + id, id, null));
const firstLookups = [];
for (let i = 0; i < 12; i++) {
  const fresh = buildIndex(skewed);
  const start = performance.now();
  const hits = fresh.getQueryResults('alex');
  const elapsed = performance.now() - start;
  assert.equal(hits.length, Math.min(10, size));
  if (i >= 3) {
    firstLookups.push(elapsed * 1000);
  }
}
report('First shared prefix', firstLookups);

const source = buildIndex();
for (const [label, queries] of [
  ['Common prefix', ['a', 'ch', 's', 'mi']],
  ['Multiple words', ['al ca', 'ch co', 'so si', 'no mi']],
  ['Alias', ['acart', 'csmi', 'osil', 'atan']],
  ['Missing prefix', ['alexz', 'chaz', 'simo', 'mika']],
  ['Missing combination', ['alex ali', 'chris mia', 'sofia leo', 'mia noah']],
  ['Missing second word', ['al x', 'ch x', 'so x', 'mi x']],
  ['Typing a handle', ['c', 'cc', 'cco', 'ccos', 'ccost', 'ccosta', 'ccosta1', 'ccosta12']],
] as const) {
  measure(
    label,
    () => {
      let matches = 0;
      for (const query of queries) {
        matches += source.getQueryResults(query).length;
      }
      return matches;
    },
    queries.length,
  );
}

const replacements = people.map(
  ({ alias, id, text }) => new TypeaheadDataSourceEntry('New ' + text, id, null, ['new' + alias]),
);
let batch = replacements;
let index = 0;
measure('Update one entry', () => {
  source.updateEntry(batch[index++]);
  if (index === size) {
    index = 0;
    batch = batch === entries ? replacements : entries;
  }
  return source.getSnapshot();
});
assert(checksum > 0);
