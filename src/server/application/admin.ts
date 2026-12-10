import type { CredentialsResetDto, NetworkAllowlistDto } from "../../shared/dto/admin.ts";
import { amberError } from "../domain/errors.ts";
import { normalizeAllowlistOrigin } from "../domain/network-policy.ts";
import type { RequestPrincipal } from "../domain/user.ts";
import type { MasterKeyRotation } from "../ports/master-key-rotation.ts";
import type { Repository } from "../ports/repository.ts";
import { defaultInstanceSettings } from "./instance-settings.ts";

export interface AdminServiceOptions {
  repository: Repository;
  rotation: MasterKeyRotation;
  /** Platform logins in progress (the login coordinator): every one ends when every credential is reset. */
  platformLogins?: { cancelAll(): void };
  now?: () => number;
}

/** Administration is admin-only; routes call this before parsing so a non-admin learns nothing from validation. */
export function requireAdmin(principal: RequestPrincipal): void {
  if (principal.role !== "admin") {
    throw amberError("forbidden", "administration requires the admin role");
  }
}

/**
 * Instance administration: the outbound allowlist and the credentials reset. Every method
 * checks the admin role itself. Server mode has exactly one account, always an
 * administrator, so there are no accounts to manage here.
 */
export class AdminService {
  private readonly options: AdminServiceOptions;
  private readonly now: () => number;

  constructor(options: AdminServiceOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
  }

  getAllowlist(principal: RequestPrincipal): NetworkAllowlistDto {
    requireAdmin(principal);
    return { origins: this.options.repository.withTransaction((scope) => scope.networkAllowlist.list().map((entry) => entry.origin)) };
  }

  /**
   * Replaces the whole list; every entry must be one exact origin `scheme://host[:port]`,
   * without wildcards, CIDRs or paths.
   */
  putAllowlist(principal: RequestPrincipal, body: NetworkAllowlistDto): NetworkAllowlistDto {
    requireAdmin(principal);
    const origins = [...new Set(body.origins.map(normalizeAllowlistOrigin))];
    const now = this.now();
    return this.options.repository.withTransaction((scope) => {
      const existing = new Map(scope.networkAllowlist.list().map((entry) => [entry.origin, entry]));
      // Entries that stay keep their original actor and time.
      scope.networkAllowlist.replace(origins.map((origin) => existing.get(origin) ?? { origin, createdByUserId: principal.userId, createdAt: now }));
      return { origins: scope.networkAllowlist.list().map((entry) => entry.origin) };
    });
  }

  /**
   * "Reset all credentials", in its fixed order: one transaction removes
   * every Secret with every reference to one and records the time; replacing the master
   * key follows as a separate step. A failure there leaves a consistent state (nothing
   * left to decrypt) and the call can simply be repeated.
   */
  async resetCredentials(principal: RequestPrincipal): Promise<CredentialsResetDto> {
    requireAdmin(principal);
    const credentialsResetAt = this.now();
    this.options.repository.withTransaction((scope) => {
      scope.platformAccounts.deleteAll();
      scope.providerProfiles.clearAllCredentialRefs();
      scope.asrProfiles.clearAllCredentialRefs();
      scope.webSearchProfiles.clearCredentials();
      scope.secretEnvelopes.deleteAll();
      const settings = scope.instanceSettings.get() ?? defaultInstanceSettings(credentialsResetAt);
      scope.instanceSettings.put({ ...settings, credentialsResetAt });
    });
    // Before anything else runs: a login attempt still in progress must not store a new Secret.
    this.options.platformLogins?.cancelAll();
    await this.options.rotation.rotate();
    return { credentialsResetAt };
  }
}
