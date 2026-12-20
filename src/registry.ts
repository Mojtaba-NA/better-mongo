import type { CollectionLike } from './collection.ts';
import type { AnyField } from './field.ts';

/**
 * A registered model's runtime entry, used to resolve populate targets
 * by name (string-form refs and `model` populate options) and `$lookup`
 * targets for the aggregation walker.
 */
export interface RegistryEntry {
  readonly name: string;
  readonly collection: CollectionLike<any>;
  readonly def: Record<string, AnyField>;
  readonly timestamps?: boolean;
}

const entries = new Map<string, RegistryEntry>();

export function registerModel(entry: RegistryEntry): void {
  entries.set(entry.name, entry);
}

export function getRegisteredModel(name: string): RegistryEntry | undefined {
  return entries.get(name);
}

export function listRegisteredModels(): RegistryEntry[] {
  return [...entries.values()];
}

/**
 * Resolve a `$lookup.from` value to a MongoDB collection name.
 * Collection names win when they already match a registered collection;
 * otherwise a model name is rewritten to that model's collection.
 */
export function resolveLookupFrom(from: string): string {
  for (const entry of entries.values()) {
    if (entry.collection.collectionName === from) return from;
  }
  const named = entries.get(from);
  return named === undefined ? from : named.collection.collectionName;
}
