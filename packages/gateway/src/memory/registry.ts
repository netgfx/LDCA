import type { MemoryProvider } from "@ldca/contracts";

/**
 * Runtime-agnostic registry for swappable MemoryProvider backends.
 * New backends (file, HTTP, Cognee, Cloudflare D1 / DO SQLite) register here
 * without changing contracts or broker routes.
 */
export type MemoryProviderFactory = (ctx: Record<string, unknown>) => MemoryProvider;

const PROVIDERS = new Map<string, MemoryProviderFactory>();

export function registerMemoryProvider(id: string, factory: MemoryProviderFactory): void {
  const key = id.trim();
  if (!key) throw new Error("Memory provider id must be non-empty");
  PROVIDERS.set(key, factory);
}

export function listMemoryProviders(): string[] {
  return [...PROVIDERS.keys()].sort();
}

export function createMemoryProvider(
  id: string,
  ctx: Record<string, unknown> = {}
): MemoryProvider {
  const key = id.trim();
  const factory = PROVIDERS.get(key);
  if (!factory) {
    const known = listMemoryProviders();
    throw new Error(
      `Unknown memory provider "${key}". Registered providers: ${known.length ? known.join(", ") : "(none)"}`
    );
  }
  return factory(ctx);
}
