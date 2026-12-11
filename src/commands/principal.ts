import { localHumanContext, requireScope, type PrincipalType, type RequestContext, type Scope } from "../core/context";
import { withMutationLock } from "../core/lock";
import {
  createPrincipal,
  disablePrincipal,
  getPrincipal,
  listPrincipals,
  listTokens,
  mintToken,
  revokeToken,
  type Principal,
  type TokenRecord,
} from "../core/principals";

// Every handler defaults `ctx` to the local-CLI trust zone (same default nextForRole uses) so the
// existing single-operator CLI usage keeps working unmodified -- a future remote/service-mode
// caller passes its own authenticated RequestContext instead.

export function runPrincipalAdd(name: string, type: PrincipalType, ctx: RequestContext = localHumanContext()): Principal {
  requireScope(ctx, "admin:principals");
  return withMutationLock(() => createPrincipal({ name, type }));
}

export function runPrincipalList(ctx: RequestContext = localHumanContext()): Principal[] {
  requireScope(ctx, "admin:principals");
  return listPrincipals();
}

export function runPrincipalDisable(id: string, ctx: RequestContext = localHumanContext()): Principal {
  requireScope(ctx, "admin:principals");
  if (!getPrincipal(id)) throw new Error(`Principal not found: ${id}`);
  return withMutationLock(() => disablePrincipal(id));
}

export function runPrincipalTokenMint(
  principalId: string,
  fields: { scopes: Scope[]; zones: string[]; expiresAt?: string },
  ctx: RequestContext = localHumanContext()
): { record: TokenRecord; rawToken: string } {
  requireScope(ctx, "admin:tokens");
  const expiresAt = fields.expiresAt ?? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  return withMutationLock(() => mintToken({ principalId, scopes: fields.scopes, zones: fields.zones, expiresAt }));
}

export function runPrincipalTokenList(principalId?: string, ctx: RequestContext = localHumanContext()): TokenRecord[] {
  requireScope(ctx, "admin:tokens");
  return listTokens(principalId);
}

export function runPrincipalTokenRevoke(tokenId: string, ctx: RequestContext = localHumanContext()): TokenRecord {
  requireScope(ctx, "admin:tokens");
  return withMutationLock(() => revokeToken(tokenId));
}
