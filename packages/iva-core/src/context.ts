import { AsyncLocalStorage } from "node:async_hooks";

export interface ContextKey<T> {
  readonly name: string;
  readonly __type?: T;
}

export function createContextKey<T>(name: string): ContextKey<T> {
  return { name };
}

export class ContextContainer {
  private readonly values = new Map<string, unknown>();

  set<T>(key: ContextKey<T>, value: T): this {
    this.values.set(key.name, value);
    return this;
  }

  get<T>(key: ContextKey<T>): T | undefined {
    return this.values.get(key.name) as T | undefined;
  }

  has<T>(key: ContextKey<T>): boolean {
    return this.values.has(key.name);
  }
}

export const contextStorage = new AsyncLocalStorage<ContextContainer>();
export const AuthKey = createContextKey<unknown>("auth");
export const SessionKey = createContextKey<unknown>("session");
export const InitiatorAuthKey = createContextKey<unknown>("initiatorAuth");
export const ParentSessionKey = createContextKey<unknown>("parentSession");
export const ConnectionRegistryKey = createContextKey<unknown>("connectionRegistry");
