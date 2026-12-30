export {
  FactoryDatabase,
  DEFAULT_WORKSPACE_ID,
  SHARED_AUTH_SCOPE,
  type StoredTask,
  type StoredAuthSession,
} from "./db.js";
export { runMigrations, type MigrationOptions } from "./migrations.js";
export {
  createSqliteStores,
  SqliteTxRunner,
  SqliteWorkspaceStore,
  SqliteWorkspaceRegistryStore,
  SqliteAuthVaultStore,
} from "./stores/sqlite.js";
export {
  AuthSessionManager,
  EnvSecretProvider,
  LocalKeyProvider,
  computeMcpBindingHash,
  resolveAuthScopeForMcp,
  loadOrCreateControlToken,
  type TokenResult,
} from "./auth.js";
export {
  createControlApp,
  createHooksApp,
  createBrokerApp,
  createGatewayApp,
  createDaemonControlApp,
  startGatewayServer,
  type GatewayAppOptions,
} from "./app.js";
export {
  PayloadTooLargeError,
  constantTimeEqualStr,
  hmacSha256Hex,
  readBodyWithLimit,
  sha256BytesHex,
  verifyHookSignature,
  type HookVerifierKind,
  type VerifyHookResult,
} from "./signatures.js";
export {
  createMultiWorkspaceHooksApp,
  type MultiWorkspaceHooksOptions,
} from "./hooks.js";
export {
  createAnthropicLlmProxyApp,
  createOpenAiLlmProxyApp,
  type BudgetCheckResult,
  type LlmProxyOptions,
  type OpenAiProxyOptions,
} from "./llm-proxy.js";
export {
  createCoreControlApp,
  createCoreHooksApp,
  createCoreBrokerApp,
  createCoreGatewayApp,
  type CoreGatewayOptions,
  type CoreAuthManager,
  type CoreTriggerEvaluator,
} from "./core.js";
export {
  SqliteMemoryProvider,
  SqliteMemoryStore,
} from "./stores/sqlite-memory.js";
export {
  MemoryError,
  MemoryService,
  detectSecretPattern,
  rankMemories,
  redactEmails,
  type AgentMemoryContext,
  type MemoryAuditSink,
  type MemoryServiceOptions,
} from "./memory/service.js";
export {
  createMemoryProvider,
  listMemoryProviders,
  registerMemoryProvider,
  type MemoryProviderFactory,
} from "./memory/registry.js";
export {
  mountMemoryBrokerRoutes,
  type BrokerMemoryAuth,
} from "./memory/routes.js";
export { SqliteTaskQuestionStore } from "./stores/sqlite-questions.js";
export {
  mountQuestionBrokerRoutes,
  type BrokerQuestionStorePort,
} from "./questions/routes.js";
import { registerMemoryProvider } from "./memory/registry.js";
import { SqliteMemoryProvider } from "./stores/sqlite-memory.js";
import type { FactoryDatabase as FactoryDbType } from "./db.js";
import type { SqliteTxRunner } from "./stores/sqlite.js";
import type { DatabaseSync } from "node:sqlite";

registerMemoryProvider("sqlite", (ctx) => {
  const factoryDb = ctx.factoryDb as FactoryDbType | undefined;
  if (factoryDb) return factoryDb.memory;
  const db = ctx.db as DatabaseSync | undefined;
  const tx = ctx.tx as SqliteTxRunner | undefined;
  if (!db || !tx) {
    throw new Error('Memory provider "sqlite" requires { factoryDb } or { db, tx } context');
  }
  return new SqliteMemoryProvider(db, tx);
});
