// Host metadata travels with shallow in-process projections. JSON and the SDK
// record types keep their existing shape.
const packEntryAlias = Symbol.for("openclaw.packEntryAlias");

export function recordPackEntryAlias<T extends object>(record: T, alias?: string): T {
  if (alias) {
    Object.defineProperty(record, packEntryAlias, { enumerable: true, value: alias });
  }
  return record;
}

export function readPackEntryAlias(record: object): string | undefined {
  // SAFETY: Only recordPackEntryAlias writes this symbol, with a string value.
  return (record as { [packEntryAlias]?: string })[packEntryAlias];
}
