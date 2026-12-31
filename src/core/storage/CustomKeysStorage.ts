/**
 * CustomKeysStorage - Secure storage for custom API keys
 * Uses Electron safeStorage (macOS Keychain / Windows DPAPI)
 *
 * Integration keys default to the active organization. "All my orgs" (shared vault) is opt-in.
 * Session/auth tokens stay global.
 */

import fs from "fs/promises";
import path from "path";
import type { KeyClientAccess } from "../types/customKeys.js";
import { DEFAULT_KEY_CLIENT_ACCESS, normalizeKeyClientAccess } from "../types/customKeys.js";
import {
  isGlobalCustomKeyName,
  isPaprPlatformApiKeyName,
} from "./customKeysScope.js";
import { isInternalPaprNamespaceApiKeyName } from "../utils/paprApiKey.js";
import {
  LOCAL_ORG_ID,
  SHARED_ORG_ID,
  normalizeIntegrationKeyVaultAudience,
  resolveIntegrationKeyOrganizationId,
  type IntegrationKeyOrgScope,
  type IntegrationKeyVaultAudience,
} from "./customKeysVault.js";
import {
  dedupeCustomKeysByName,
  pickNewestCustomKeyByName,
  pickNewestCustomKeyEntryByName,
} from "./customKeysDedupe.js";
import {
  sharedMirrorKeyId,
  sharedNamesToPrune,
  type SharedVaultKeyInput,
  type VaultOrigin,
} from "./sharedVaultMirror.js";
import electron from "electron";
const { app, safeStorage } = electron;

export interface CustomKey {
  id: string;
  name: string;
  description?: string;
  permission: "always" | "ask";
  /** How much Pen may do with this service's tools (MCP sign-ins). Unset = ask. */
  penAccess?: "read" | "ask" | "full";
  clientAccess: KeyClientAccess;
  encryptedValue: string;
  createdAt: string;
  updatedAt: string;
  source?: "manual" | "oauth";
  managedBy?: "oauth";
  oauthProvider?: "openai" | "anthropic" | "google";
  vaultAudience?: IntegrationKeyVaultAudience;
  vaultOrigin?: VaultOrigin;
  sharedShareScope?: Extract<
    IntegrationKeyVaultAudience,
    "namespace" | "org" | "members"
  >;
  sharedOwnerUserId?: string;
  sharedSyncedAt?: string;
  /** Set when a teammate shared the same key name but this local key wins. */
  vaultSharedNameCollision?: boolean;
  vaultAudienceMemberIds?: string[];
  vaultShareBlocked?: boolean;
  vaultShareBlockedOwnerUserId?: string;
}

export interface VaultShareConflictInput {
  name: string;
  ownerUserId?: string;
  shareScope?: string;
  reason?: string;
}

export interface CustomKeyInput {
  name: string;
  value: string;
  description?: string;
  permission?: "always" | "ask";
  penAccess?: "read" | "ask" | "full";
  clientAccess?: KeyClientAccess;
  /** Default: the active organization. Use "all" for every org (shared vault). Updates keep the existing scope. */
  orgScope?: IntegrationKeyOrgScope;
  /** Parse org id when orgScope is organization (defaults to active org). */
  organizationId?: string;
  /** Who can use this key in cloud vault: user, team (namespace), or organization. */
  vaultAudience?: IntegrationKeyVaultAudience;
  vaultAudienceMemberIds?: string[];
  source?: "manual" | "oauth";
  managedBy?: "oauth";
  oauthProvider?: "openai" | "anthropic" | "google";
}

export type CustomKeyStorageScope = "global" | "shared" | "org";

export interface CustomKeyMetadata {
  id: string;
  name: string;
  description?: string;
  permission: "always" | "ask";
  penAccess?: "read" | "ask" | "full";
  clientAccess: KeyClientAccess;
  createdAt: string;
  updatedAt: string;
  source?: "manual" | "oauth";
  managedBy?: "oauth";
  oauthProvider?: "openai" | "anthropic" | "google";
  scope: CustomKeyStorageScope;
  orgScope: IntegrationKeyOrgScope | "global";
  organizationId?: string;
  vaultAudience: IntegrationKeyVaultAudience;
  vaultOrigin?: VaultOrigin;
  sharedShareScope?: Extract<
    IntegrationKeyVaultAudience,
    "namespace" | "org" | "members"
  >;
  sharedOwnerUserId?: string;
  sharedSyncedAt?: string;
  vaultSharedNameCollision?: boolean;
  vaultAudienceMemberIds?: string[];
  vaultShareBlocked?: boolean;
  vaultShareBlockedOwnerUserId?: string;
}

export interface CustomKeysVaultContext {
  organizationId: string | null;
  isLocalVault: boolean;
}

export class CustomKeysStorage {
  private static readonly LOCAL_ORG_ID = LOCAL_ORG_ID;
  private static readonly SHARED_ORG_ID = SHARED_ORG_ID;

  private dataDir: string;
  private legacyKeysFile: string;
  private globalKeysFile: string;
  private globalKeys: Map<string, CustomKey> = new Map();
  private sharedKeys: Map<string, CustomKey> = new Map();
  private orgKeys: Map<string, CustomKey> = new Map();
  private activeOrganizationId: string | null = null;
  private legacyMigrationComplete = false;

  constructor() {
    this.dataDir = path.join(app.getPath("userData"), "data");
    this.legacyKeysFile = path.join(this.dataDir, "custom-keys.json");
    this.globalKeysFile = path.join(this.dataDir, "custom-keys.global.json");
  }

  async initialize(): Promise<void> {
    await fs.mkdir(this.dataDir, { recursive: true });
    await this.loadGlobalKeys();
    await this.loadSharedKeys();
    await this.migrateLegacyKeysFileIfNeeded();
    await this.loadOrgKeys(CustomKeysStorage.LOCAL_ORG_ID);
  }

  getActiveOrganizationId(): string | null {
    return this.activeOrganizationId;
  }

  async setActiveOrganization(organizationId: string): Promise<void> {
    const normalizedOrgId = organizationId.trim();
    if (!normalizedOrgId) {
      throw new Error("organizationId is required");
    }

    // Already active: the in-memory map is the source of truth (this process is the
    // only writer). Re-reading the file here raced concurrent IPC writes: a list
    // that reloaded mid-add put the old map back and the next save dropped the key.
    if (this.activeOrganizationId === normalizedOrgId) {
      return;
    }

    if (this.activeOrganizationId) {
      await this.saveOrgKeys(this.activeOrganizationId);
    }

    this.activeOrganizationId = normalizedOrgId;
    await this.migrateLegacyKeysFileIfNeeded();
    await fs.mkdir(path.dirname(this.orgKeysFile(normalizedOrgId)), {
      recursive: true,
    });
    await this.loadOrgKeys(normalizedOrgId);
  }

  /** Align in-memory vault with the active Papr workspace (gateway / profile). */
  async ensureOrganizationVault(
    organizationId: string | null | undefined,
  ): Promise<void> {
    const normalizedOrgId = organizationId?.trim();
    if (
      !normalizedOrgId ||
      normalizedOrgId === CustomKeysStorage.SHARED_ORG_ID ||
      normalizedOrgId === CustomKeysStorage.LOCAL_ORG_ID
    ) {
      return;
    }

    await this.setActiveOrganization(normalizedOrgId);
  }

  private orgKeysFile(organizationId: string): string {
    return path.join(this.dataDir, "orgs", organizationId, "custom-keys.json");
  }

  private encryptValue(value: string): string {
    if (!safeStorage.isEncryptionAvailable()) {
      console.warn(
        "[CustomKeys] Encryption not available, using base64 encoding",
      );
      return Buffer.from(value).toString("base64");
    }
    return safeStorage.encryptString(value).toString("base64");
  }

  private decryptValue(encryptedValue: string): string {
    if (!safeStorage.isEncryptionAvailable()) {
      return Buffer.from(encryptedValue, "base64").toString("utf-8");
    }
    const buffer = Buffer.from(encryptedValue, "base64");
    return safeStorage.decryptString(buffer);
  }

  private normalizeStoredKeys(
    data: Record<string, CustomKey>,
  ): Map<string, CustomKey> {
    const keys = new Map(Object.entries(data));
    for (const [, key] of keys) {
      if (!key.clientAccess) {
        key.clientAccess = DEFAULT_KEY_CLIENT_ACCESS;
      }
    }
    return keys;
  }

  private async readKeysFile(
    keysFile: string,
  ): Promise<Map<string, CustomKey>> {
    try {
      const exists = await fs
        .access(keysFile)
        .then(() => true)
        .catch(() => false);
      if (!exists) {
        return new Map();
      }
      const fileContent = await fs.readFile(keysFile, "utf-8");
      const data = JSON.parse(fileContent) as Record<string, CustomKey>;
      return this.normalizeStoredKeys(data);
    } catch (error) {
      console.error(`[CustomKeys] Failed to load keys from ${keysFile}:`, error);
      return new Map();
    }
  }

  private async writeKeysFile(
    keysFile: string,
    keys: Map<string, CustomKey>,
  ): Promise<void> {
    // Snapshot now, write in order: concurrent IPC requests used to share one .tmp
    // path, so one rename could fail (ENOENT) or an older snapshot could land last.
    const json = JSON.stringify(Object.fromEntries(keys), null, 2);
    const prev = this.fileWrites.get(keysFile) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(async () => {
      const tempFile = `${keysFile}.${process.pid}.${++this.tmpSeq}.tmp`;
      await fs.mkdir(path.dirname(keysFile), { recursive: true });
      await fs.writeFile(tempFile, json, "utf-8");
      await fs.rename(tempFile, keysFile);
    });
    this.fileWrites.set(keysFile, next);
    try {
      await next;
    } finally {
      if (this.fileWrites.get(keysFile) === next) this.fileWrites.delete(keysFile);
    }
  }
  private readonly fileWrites = new Map<string, Promise<void>>();
  private tmpSeq = 0;

  private async loadGlobalKeys(): Promise<void> {
    this.globalKeys = await this.readKeysFile(this.globalKeysFile);
    if (dedupeCustomKeysByName(this.globalKeys)) {
      await this.writeKeysFile(this.globalKeysFile, this.globalKeys);
    }
    if (this.globalKeys.size > 0) {
      return;
    }

    const legacyExists = await fs
      .access(this.legacyKeysFile)
      .then(() => true)
      .catch(() => false);
    if (!legacyExists) {
      return;
    }

    const legacyKeys = await this.readKeysFile(this.legacyKeysFile);
    for (const [id, key] of legacyKeys) {
      if (isGlobalCustomKeyName(key.name)) {
        this.globalKeys.set(id, key);
      }
    }
    if (this.globalKeys.size > 0) {
      await this.writeKeysFile(this.globalKeysFile, this.globalKeys);
    }
  }

  private async loadSharedKeys(): Promise<void> {
    this.sharedKeys = await this.readKeysFile(
      this.orgKeysFile(CustomKeysStorage.SHARED_ORG_ID),
    );
    if (dedupeCustomKeysByName(this.sharedKeys)) {
      await this.saveSharedKeys();
    }
  }

  private async saveSharedKeys(): Promise<void> {
    await this.writeKeysFile(
      this.orgKeysFile(CustomKeysStorage.SHARED_ORG_ID),
      this.sharedKeys,
    );
  }

  private async loadOrgKeys(organizationId: string): Promise<void> {
    this.orgKeys = await this.loadOrgKeysForOrganization(organizationId);
    if (dedupeCustomKeysByName(this.orgKeys)) {
      await this.saveOrgKeys(organizationId);
    }
  }

  private async persistOrgKeysForOrganization(
    organizationId: string,
    keys: Map<string, CustomKey>,
  ): Promise<void> {
    if (this.activeOrganizationId === organizationId) {
      this.orgKeys = keys;
    }
    await this.writeKeysFile(this.orgKeysFile(organizationId), keys);
  }

  private async loadOrgKeysForOrganization(
    organizationId: string,
  ): Promise<Map<string, CustomKey>> {
    return this.readKeysFile(this.orgKeysFile(organizationId));
  }

  private async saveGlobalKeys(): Promise<void> {
    await this.writeKeysFile(this.globalKeysFile, this.globalKeys);
  }

  private async saveOrgKeys(organizationId: string): Promise<void> {
    await this.writeKeysFile(this.orgKeysFile(organizationId), this.orgKeys);
  }

  private async migrateLegacyKeysFileIfNeeded(): Promise<void> {
    if (this.legacyMigrationComplete) {
      return;
    }

    const legacyExists = await fs
      .access(this.legacyKeysFile)
      .then(() => true)
      .catch(() => false);
    if (!legacyExists) {
      this.legacyMigrationComplete = true;
      return;
    }

    const legacyKeys = await this.readKeysFile(this.legacyKeysFile);
    const globalKeys = new Map(this.globalKeys);
    const sharedKeys = new Map(this.sharedKeys);

    for (const [id, key] of legacyKeys) {
      if (isGlobalCustomKeyName(key.name)) {
        globalKeys.set(id, key);
      } else {
        sharedKeys.set(id, key);
      }
    }

    this.globalKeys = globalKeys;
    this.sharedKeys = sharedKeys;
    await this.saveGlobalKeys();
    await this.saveSharedKeys();

    const backupPath = `${this.legacyKeysFile}.migrated`;
    await fs.rename(this.legacyKeysFile, backupPath).catch(() => undefined);
    this.legacyMigrationComplete = true;
    console.log(
      `[CustomKeys] Migrated legacy keys into shared vault + global vault`,
    );
  }

  getVaultContext(): CustomKeysVaultContext {
    const organizationId = this.activeOrganizationId;
    return {
      organizationId,
      isLocalVault:
        !organizationId || organizationId === CustomKeysStorage.LOCAL_ORG_ID,
    };
  }

  private normalizeKeyName(input: string): string {
    return input.trim().toUpperCase();
  }

  private resolveStorageTarget(input: CustomKeyInput): {
    scope: CustomKeyStorageScope;
    organizationId?: string;
  } {
    if (isGlobalCustomKeyName(input.name)) {
      return { scope: "global" };
    }
    if (isPaprPlatformApiKeyName(input.name)) {
      const organizationId = resolveIntegrationKeyOrganizationId({
        orgScope: "organization",
        organizationId: input.organizationId,
        activeOrganizationId: this.activeOrganizationId,
      });
      return { scope: "org", organizationId };
    }
    if (input.orgScope === "all") {
      return { scope: "shared", organizationId: CustomKeysStorage.SHARED_ORG_ID };
    }
    const organizationId = resolveIntegrationKeyOrganizationId({
      orgScope: input.orgScope,
      organizationId: input.organizationId,
      activeOrganizationId: this.activeOrganizationId,
    });
    if (organizationId === CustomKeysStorage.SHARED_ORG_ID) {
      return { scope: "shared", organizationId };
    }
    return { scope: "org", organizationId };
  }

  private getTargetMap(
    scope: CustomKeyStorageScope,
    organizationId?: string,
  ): Map<string, CustomKey> {
    if (scope === "global") {
      return this.globalKeys;
    }
    if (scope === "shared") {
      return this.sharedKeys;
    }
    const activeOrgId =
      this.activeOrganizationId ?? CustomKeysStorage.LOCAL_ORG_ID;
    const targetOrgId = organizationId ?? activeOrgId;
    if (targetOrgId === activeOrgId) {
      return this.orgKeys;
    }
    throw new Error(
      "Cannot mutate a non-active organization vault in memory. Use persistOrgKeysForOrganization.",
    );
  }

  private findKeyByName(name: string): CustomKey | undefined {
    const orgKey = pickNewestCustomKeyByName(this.orgKeys.values(), name);
    if (orgKey) {
      return orgKey;
    }
    const sharedKey = pickNewestCustomKeyByName(this.sharedKeys.values(), name);
    if (sharedKey) {
      return sharedKey;
    }
    return pickNewestCustomKeyByName(this.globalKeys.values(), name);
  }

  private findKeyEntryByName(
    name: string,
  ): {
    scope: CustomKeyStorageScope;
    organizationId?: string;
    id: string;
    key: CustomKey;
  } | null {
    const orgEntry = pickNewestCustomKeyEntryByName(this.orgKeys.entries(), name);
    if (orgEntry) {
      return {
        scope: "org",
        organizationId: this.activeOrganizationId ?? CustomKeysStorage.LOCAL_ORG_ID,
        id: orgEntry.id,
        key: orgEntry.key,
      };
    }
    const sharedEntry = pickNewestCustomKeyEntryByName(
      this.sharedKeys.entries(),
      name,
    );
    if (sharedEntry) {
      return {
        scope: "shared",
        organizationId: CustomKeysStorage.SHARED_ORG_ID,
        id: sharedEntry.id,
        key: sharedEntry.key,
      };
    }
    const globalEntry = pickNewestCustomKeyEntryByName(
      this.globalKeys.entries(),
      name,
    );
    if (globalEntry) {
      return { scope: "global", id: globalEntry.id, key: globalEntry.key };
    }
    return null;
  }

  private findKeyEntryById(
    keyId: string,
  ): {
    scope: CustomKeyStorageScope;
    organizationId?: string;
    key: CustomKey;
  } | null {
    const orgKey = this.orgKeys.get(keyId);
    if (orgKey) {
      return {
        scope: "org",
        organizationId: this.activeOrganizationId ?? CustomKeysStorage.LOCAL_ORG_ID,
        key: orgKey,
      };
    }
    const sharedKey = this.sharedKeys.get(keyId);
    if (sharedKey) {
      return {
        scope: "shared",
        organizationId: CustomKeysStorage.SHARED_ORG_ID,
        key: sharedKey,
      };
    }
    const globalKey = this.globalKeys.get(keyId);
    if (globalKey) {
      return { scope: "global", key: globalKey };
    }
    return null;
  }

  private async persistKeyScope(
    scope: CustomKeyStorageScope,
    organizationId?: string,
  ): Promise<void> {
    if (scope === "global") {
      await this.saveGlobalKeys();
      return;
    }
    if (scope === "shared") {
      await this.saveSharedKeys();
      return;
    }
    const orgId =
      organizationId ??
      this.activeOrganizationId ??
      CustomKeysStorage.LOCAL_ORG_ID;
    await this.saveOrgKeys(orgId);
  }

  private removeDuplicateKeyNames(
    name: string,
    keepId: string,
    scope: CustomKeyStorageScope,
  ): void {
    const expectedName = this.normalizeKeyName(name);
    const targetMap =
      scope === "global"
        ? this.globalKeys
        : scope === "shared"
          ? this.sharedKeys
          : this.orgKeys;
    for (const [id, key] of targetMap) {
      if (id !== keepId && this.normalizeKeyName(key.name) === expectedName) {
        targetMap.delete(id);
      }
    }
  }

  private mapKeyMetadata(
    key: CustomKey,
    scope: CustomKeyStorageScope,
    organizationId?: string,
  ): CustomKeyMetadata {
    const orgScope: IntegrationKeyOrgScope | "global" =
      scope === "global"
        ? "global"
        : scope === "shared"
          ? "all"
          : "organization";

    return {
      id: key.id,
      name: key.name,
      description: key.description,
      permission: key.permission,
      ...(key.penAccess ? { penAccess: key.penAccess } : {}),
      clientAccess: normalizeKeyClientAccess(key.clientAccess),
      createdAt: key.createdAt,
      updatedAt: key.updatedAt,
      source: key.source,
      managedBy: key.managedBy,
      oauthProvider: key.oauthProvider,
      scope,
      orgScope,
      organizationId,
      vaultAudience: normalizeIntegrationKeyVaultAudience(key.vaultAudience),
      ...(key.vaultOrigin ? { vaultOrigin: key.vaultOrigin } : {}),
      ...(key.sharedShareScope ? { sharedShareScope: key.sharedShareScope } : {}),
      ...(key.sharedOwnerUserId
        ? { sharedOwnerUserId: key.sharedOwnerUserId }
        : {}),
      ...(key.sharedSyncedAt ? { sharedSyncedAt: key.sharedSyncedAt } : {}),
      ...(key.vaultSharedNameCollision
        ? { vaultSharedNameCollision: key.vaultSharedNameCollision }
        : {}),
      ...(key.vaultAudienceMemberIds?.length
        ? { vaultAudienceMemberIds: key.vaultAudienceMemberIds }
        : {}),
      ...(key.vaultShareBlocked ? { vaultShareBlocked: key.vaultShareBlocked } : {}),
      ...(key.vaultShareBlockedOwnerUserId
        ? { vaultShareBlockedOwnerUserId: key.vaultShareBlockedOwnerUserId }
        : {}),
    };
  }

  async reconcileShareSyncResult(input: {
    conflicts: VaultShareConflictInput[];
    syncedNames: string[];
  }): Promise<{ blocked: number; cleared: number }> {
    const activeOrgId =
      this.activeOrganizationId ?? CustomKeysStorage.LOCAL_ORG_ID;
    const now = new Date().toISOString();
    let blocked = 0;
    let cleared = 0;
    const syncedNames = new Set(
      input.syncedNames.map((name) => this.normalizeKeyName(name)),
    );

    // Keys saved for "all my orgs" live in the shared file, not the org file —
    // both must show "Not shared" when the cloud refuses them.
    let orgDirty = false;
    let sharedDirty = false;
    for (const conflict of input.conflicts) {
      const entry = this.findKeyEntryByName(conflict.name);
      if (!entry || entry.key.vaultOrigin === "shared") {
        continue;
      }
      if (entry.scope !== "org" && entry.scope !== "shared") {
        continue;
      }
      const target = entry.scope === "org" ? this.orgKeys : this.sharedKeys;
      target.set(entry.id, {
        ...entry.key,
        vaultShareBlocked: true,
        ...(conflict.ownerUserId
          ? { vaultShareBlockedOwnerUserId: conflict.ownerUserId }
          : {}),
        updatedAt: now,
      });
      if (entry.scope === "org") orgDirty = true;
      else sharedDirty = true;
      blocked += 1;
    }

    for (const target of [this.orgKeys, this.sharedKeys]) {
      for (const [id, key] of target.entries()) {
        if (key.vaultOrigin === "shared") {
          continue;
        }
        if (!syncedNames.has(this.normalizeKeyName(key.name))) {
          continue;
        }
        if (!key.vaultShareBlocked && !key.vaultShareBlockedOwnerUserId) {
          continue;
        }
        const nextKey: CustomKey = { ...key, updatedAt: now };
        delete nextKey.vaultShareBlocked;
        delete nextKey.vaultShareBlockedOwnerUserId;
        target.set(id, nextKey);
        if (target === this.orgKeys) orgDirty = true;
        else sharedDirty = true;
        cleared += 1;
      }
    }

    if (orgDirty) {
      await this.persistOrgKeysForOrganization(activeOrgId, this.orgKeys);
    }
    if (sharedDirty) {
      await this.saveSharedKeys();
    }
    if (blocked > 0 || cleared > 0) {
      console.log(
        `[CustomKeys] Share sync reconciled (blocked=${blocked}, cleared=${cleared})`,
      );
    }

    return { blocked, cleared };
  }

  async syncSharedMirrors(
    keys: SharedVaultKeyInput[],
  ): Promise<{ upserted: number; pruned: number }> {
    const activeOrgId =
      this.activeOrganizationId ?? CustomKeysStorage.LOCAL_ORG_ID;
    let upserted = 0;
    const now = new Date().toISOString();
    const remoteNames: string[] = [];
    const remoteNameSet = new Set<string>();

    for (const input of keys) {
      const normalizedName = this.normalizeKeyName(input.name);
      remoteNames.push(normalizedName);
      remoteNameSet.add(normalizedName);

      const existing = this.findKeyByName(normalizedName);
      if (existing && existing.vaultOrigin !== "shared") {
        for (const [id, key] of this.orgKeys.entries()) {
          if (
            key.vaultOrigin === "shared" &&
            this.normalizeKeyName(key.name) === normalizedName
          ) {
            this.orgKeys.delete(id);
          }
        }
        const localEntry = this.findKeyEntryByName(normalizedName);
        if (localEntry && localEntry.scope === "org") {
          this.orgKeys.set(localEntry.id, {
            ...localEntry.key,
            vaultSharedNameCollision: true,
            updatedAt: now,
          });
        }
        continue;
      }

      const mirrorId = sharedMirrorKeyId(normalizedName);
      const mirror: CustomKey = {
        id: mirrorId,
        name: normalizedName,
        description: input.description,
        permission: input.permission ?? "always",
        ...(input.penAccess ? { penAccess: input.penAccess } : {}),
        clientAccess: normalizeKeyClientAccess(input.clientAccess),
        encryptedValue: this.encryptValue(input.value),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        vaultAudience: input.vaultAudience,
        vaultOrigin: "shared",
        sharedShareScope: input.vaultAudience,
        ...(input.sharedOwnerUserId
          ? { sharedOwnerUserId: input.sharedOwnerUserId }
          : {}),
        ...(input.sharedSyncedAt ? { sharedSyncedAt: input.sharedSyncedAt } : {}),
        ...(input.source ? { source: input.source } : {}),
      };

      this.orgKeys.set(mirrorId, mirror);
      upserted += 1;
    }

    dedupeCustomKeysByName(this.orgKeys);

    for (const [id, key] of this.orgKeys.entries()) {
      if (key.vaultOrigin === "shared" || !key.vaultSharedNameCollision) {
        continue;
      }
      const normalized = this.normalizeKeyName(key.name);
      if (!remoteNameSet.has(normalized)) {
        const { vaultSharedNameCollision: _removed, ...rest } = key;
        this.orgKeys.set(id, rest);
      }
    }

    const staleNames = sharedNamesToPrune(
      Array.from(this.orgKeys.values())
        .filter((key) => key.vaultOrigin === "shared")
        .map((key) => key.name),
      remoteNames,
    );

    let pruned = 0;
    for (const [id, key] of this.orgKeys.entries()) {
      if (key.vaultOrigin !== "shared") {
        continue;
      }
      if (!staleNames.includes(key.name)) {
        continue;
      }
      this.orgKeys.delete(id);
      pruned += 1;
    }

    await this.persistOrgKeysForOrganization(activeOrgId, this.orgKeys);
    if (upserted > 0 || pruned > 0) {
      console.log(
        `[CustomKeys] Shared vault mirrors synced (org: ${activeOrgId}, upserted: ${upserted}, pruned: ${pruned})`,
      );
    }

    return { upserted, pruned };
  }

  async listKeys(options?: { orgOnly?: boolean }): Promise<CustomKeyMetadata[]> {
    const hideInternalNamespaceKeys = (keys: CustomKeyMetadata[]) =>
      keys.filter((key) => !isInternalPaprNamespaceApiKeyName(key.name));

    if (options?.orgOnly) {
      const activeOrgId =
        this.activeOrganizationId ?? CustomKeysStorage.LOCAL_ORG_ID;
      const orgList = Array.from(this.orgKeys.values()).map((key) =>
        this.mapKeyMetadata(key, "org", activeOrgId),
      );
      const sharedList = Array.from(this.sharedKeys.values()).map((key) =>
        this.mapKeyMetadata(key, "shared", CustomKeysStorage.SHARED_ORG_ID),
      );
      return hideInternalNamespaceKeys([...orgList, ...sharedList]);
    }

    const merged: CustomKeyMetadata[] = [];
    for (const key of this.globalKeys.values()) {
      merged.push(this.mapKeyMetadata(key, "global"));
    }
    for (const key of this.sharedKeys.values()) {
      merged.push(
        this.mapKeyMetadata(key, "shared", CustomKeysStorage.SHARED_ORG_ID),
      );
    }
    for (const key of this.orgKeys.values()) {
      merged.push(
        this.mapKeyMetadata(
          key,
          "org",
          this.activeOrganizationId ?? CustomKeysStorage.LOCAL_ORG_ID,
        ),
      );
    }
    return hideInternalNamespaceKeys(merged);
  }

  async getKey(keyId: string): Promise<string | null> {
    const entry = this.findKeyEntryById(keyId);
    if (!entry) return null;

    try {
      return this.decryptValue(entry.key.encryptedValue);
    } catch (error) {
      console.error(`[CustomKeys] Failed to decrypt key ${keyId}:`, error);
      return null;
    }
  }

  async getKeyByName(name: string): Promise<string | null> {
    // No reload-on-miss: the in-memory map is the source of truth (this process is
    // the only writer). Re-reading the file mid-write brought deleted keys back.
    const key = this.findKeyByName(name);
    if (!key) return null;

    try {
      return this.decryptValue(key.encryptedValue);
    } catch (error) {
      console.error(`[CustomKeys] Failed to decrypt key ${name}:`, error);
      return null;
    }
  }

  async getKeyMetadataByName(
    name: string,
  ): Promise<Omit<CustomKey, "encryptedValue"> | null> {
    const key = this.findKeyByName(name);
    if (!key) return null;

    return {
      id: key.id,
      name: key.name,
      description: key.description,
      permission: key.permission,
      ...(key.penAccess ? { penAccess: key.penAccess } : {}),
      clientAccess: normalizeKeyClientAccess(key.clientAccess),
      createdAt: key.createdAt,
      updatedAt: key.updatedAt,
      source: key.source,
      managedBy: key.managedBy,
      oauthProvider: key.oauthProvider,
    };
  }

  async addKey(input: CustomKeyInput): Promise<CustomKey> {
    const now = new Date().toISOString();
    let existing = this.findKeyEntryByName(input.name);
    // An update that doesn't pick a scope keeps the key where it is (e.g. MCP
    // sign-in re-saving its OAuth state, or set_key changing a value), so an
    // existing all-orgs key doesn't throw "different org scope" or get moved.
    const target =
      input.orgScope === undefined && existing && existing.scope !== "global" && !isPaprPlatformApiKeyName(input.name)
        ? { scope: existing.scope, organizationId: existing.organizationId }
        : this.resolveStorageTarget(input);

    if (
      existing &&
      isPaprPlatformApiKeyName(input.name) &&
      existing.scope !== target.scope
    ) {
      await this.deleteKey(existing.id);
      existing = null;
    }

    if (existing) {
      const updatedKey: CustomKey = {
        ...existing.key,
        encryptedValue: this.encryptValue(input.value),
        ...(input.description !== undefined && { description: input.description }),
        ...(input.permission && { permission: input.permission }),
        ...(input.penAccess && { penAccess: input.penAccess }),
        ...(input.clientAccess !== undefined && {
          clientAccess: normalizeKeyClientAccess(input.clientAccess),
        }),
        ...(input.vaultAudience !== undefined && {
          vaultAudience: normalizeIntegrationKeyVaultAudience(input.vaultAudience),
        }),
        ...(input.vaultAudienceMemberIds !== undefined && {
          vaultAudienceMemberIds: input.vaultAudienceMemberIds,
        }),
        ...(input.source !== undefined && { source: input.source }),
        ...(input.managedBy !== undefined && { managedBy: input.managedBy }),
        ...(input.oauthProvider !== undefined && {
          oauthProvider: input.oauthProvider,
        }),
        updatedAt: now,
      };

      if (existing.scope === "org" && existing.organizationId !== target.organizationId) {
        throw new Error(
          `Key ${input.name} already exists in another organization vault`,
        );
      }
      if (existing.scope !== target.scope) {
        throw new Error(
          `Key ${input.name} already exists with a different org scope`,
        );
      }

      if (target.scope === "org" && target.organizationId !== this.activeOrganizationId) {
        const orgKeys = await this.loadOrgKeysForOrganization(target.organizationId!);
        orgKeys.set(existing.id, updatedKey);
        dedupeCustomKeysByName(orgKeys);
        await this.persistOrgKeysForOrganization(target.organizationId!, orgKeys);
      } else {
        const targetMap = this.getTargetMap(target.scope, target.organizationId);
        targetMap.set(existing.id, updatedKey);
        this.removeDuplicateKeyNames(input.name, existing.id, target.scope);
        await this.persistKeyScope(target.scope, target.organizationId);
      }

      return updatedKey;
    }

    const id = `key-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    const key: CustomKey = {
      id,
      name: input.name,
      description: input.description,
      permission: input.permission || "always",
      ...(input.penAccess ? { penAccess: input.penAccess } : {}),
      clientAccess: normalizeKeyClientAccess(input.clientAccess),
      encryptedValue: this.encryptValue(input.value),
      createdAt: now,
      updatedAt: now,
      vaultAudience: normalizeIntegrationKeyVaultAudience(input.vaultAudience),
      ...(input.vaultAudienceMemberIds?.length
        ? { vaultAudienceMemberIds: input.vaultAudienceMemberIds }
        : {}),
      ...(input.source !== undefined && { source: input.source }),
      ...(input.managedBy !== undefined && { managedBy: input.managedBy }),
      ...(input.oauthProvider !== undefined && {
        oauthProvider: input.oauthProvider,
      }),
    };

    if (target.scope === "org" && target.organizationId !== this.activeOrganizationId) {
      // Special case: if storing to _shared org vault (but not active org),
      // also update this.sharedKeys so findKeyByName can find it
      if (target.organizationId === CustomKeysStorage.SHARED_ORG_ID) {
        this.sharedKeys.set(id, key);
        dedupeCustomKeysByName(this.sharedKeys);
        await this.saveSharedKeys();
      } else {
        await fs.mkdir(path.dirname(this.orgKeysFile(target.organizationId!)), {
          recursive: true,
        });
        const orgKeys = await this.loadOrgKeysForOrganization(target.organizationId!);
        orgKeys.set(id, key);
        dedupeCustomKeysByName(orgKeys);
        await this.persistOrgKeysForOrganization(target.organizationId!, orgKeys);
      }
    } else {
      const targetMap = this.getTargetMap(target.scope, target.organizationId);
      targetMap.set(id, key);
      await this.persistKeyScope(target.scope, target.organizationId);
    }

    console.log(
      `[CustomKeys] Added key: ${input.name} (scope: ${target.scope}, org: ${target.organizationId ?? "global"})`,
    );
    return key;
  }

  async updateKey(
    keyId: string,
    updates: Partial<CustomKeyInput>,
  ): Promise<CustomKey | null> {
    const entry = this.findKeyEntryById(keyId);
    if (!entry) return null;

    if (entry.key.vaultOrigin === "shared") {
      throw new Error(
        "Shared integration keys are read-only on this device. Remove the local copy instead.",
      );
    }

    const nextTarget =
      updates.orgScope !== undefined || updates.organizationId !== undefined
        ? this.resolveStorageTarget({
            name: updates.name ?? entry.key.name,
            value: updates.value ?? "",
            orgScope: updates.orgScope,
            organizationId: updates.organizationId,
          })
        : {
            scope: entry.scope,
            organizationId: entry.organizationId,
          };

    const updatedKey: CustomKey = {
      ...entry.key,
      ...(updates.name && { name: updates.name }),
      ...(updates.description !== undefined && {
        description: updates.description,
      }),
      ...(updates.permission && { permission: updates.permission }),
      ...(updates.penAccess && { penAccess: updates.penAccess }),
      ...(updates.clientAccess !== undefined && {
        clientAccess: normalizeKeyClientAccess(updates.clientAccess),
      }),
      ...(updates.value && {
        encryptedValue: this.encryptValue(updates.value),
      }),
      ...(updates.vaultAudience !== undefined && {
        vaultAudience: normalizeIntegrationKeyVaultAudience(updates.vaultAudience),
      }),
      ...(updates.vaultAudienceMemberIds !== undefined && {
        vaultAudienceMemberIds: updates.vaultAudienceMemberIds,
      }),
      ...(updates.source !== undefined && { source: updates.source }),
      ...(updates.managedBy !== undefined && { managedBy: updates.managedBy }),
      ...(updates.oauthProvider !== undefined && {
        oauthProvider: updates.oauthProvider,
      }),
      updatedAt: new Date().toISOString(),
    };

    const scopeChanged =
      nextTarget.scope !== entry.scope ||
      nextTarget.organizationId !== entry.organizationId;

    if (scopeChanged) {
      const preservedValue = updates.value ?? (await this.getKey(keyId));
      if (!preservedValue) {
        return null;
      }
      await this.deleteKey(keyId);
      return this.addKey({
        name: updatedKey.name,
        value: preservedValue,
        description: updatedKey.description,
        permission: updatedKey.permission,
        penAccess: updatedKey.penAccess,
        clientAccess: updatedKey.clientAccess,
        orgScope:
          updates.orgScope ??
          (nextTarget.scope === "shared" ? "all" : "organization"),
        organizationId: nextTarget.organizationId,
        vaultAudience:
          updates.vaultAudience ?? updatedKey.vaultAudience ?? "user",
        vaultAudienceMemberIds:
          updates.vaultAudienceMemberIds ?? updatedKey.vaultAudienceMemberIds,
      });
    }

    if (entry.scope === "org" && entry.organizationId !== this.activeOrganizationId) {
      const orgKeys = await this.loadOrgKeysForOrganization(entry.organizationId!);
      orgKeys.set(keyId, updatedKey);
      await this.persistOrgKeysForOrganization(entry.organizationId!, orgKeys);
      return updatedKey;
    }

    const targetMap = this.getTargetMap(entry.scope, entry.organizationId);
    targetMap.set(keyId, updatedKey);
    await this.persistKeyScope(entry.scope, entry.organizationId);
    return updatedKey;
  }

  async deleteKey(keyId: string): Promise<boolean> {
    const entry = this.findKeyEntryById(keyId);
    if (!entry) {
      return false;
    }

    if (entry.scope === "org" && entry.organizationId !== this.activeOrganizationId) {
      const orgKeys = await this.loadOrgKeysForOrganization(entry.organizationId!);
      const existed = orgKeys.delete(keyId);
      if (existed) {
        await this.persistOrgKeysForOrganization(entry.organizationId!, orgKeys);
      }
      return existed;
    }

    const targetMap = this.getTargetMap(entry.scope, entry.organizationId);
    const existed = targetMap.delete(keyId);
    if (existed) {
      await this.persistKeyScope(entry.scope, entry.organizationId);
      console.log(`[CustomKeys] Deleted key: ${keyId}`);
    }
    return existed;
  }

  async resolvePlaceholders(
    text: string,
    allowedKeys?: string[],
  ): Promise<string> {
    let resolved = text;
    const seenNames = new Set<string>();
    const keysInPriorityOrder = [
      ...this.orgKeys.values(),
      ...this.sharedKeys.values(),
      ...this.globalKeys.values(),
    ];

    for (const key of keysInPriorityOrder) {
      if (seenNames.has(key.name)) {
        continue;
      }
      seenNames.add(key.name);

      const shouldResolve =
        key.permission === "always" ||
        (allowedKeys && allowedKeys.includes(key.name));

      if (!shouldResolve) continue;

      const placeholder = `\${${key.name}}`;
      if (resolved.includes(placeholder)) {
        const value = await this.getKey(key.id);
        if (value) {
          resolved = resolved.replace(
            new RegExp(`\\$\\{${key.name}\\}`, "g"),
            value,
          );
        }
      }
    }

    return resolved;
  }

  getRequiredKeys(text: string): string[] {
    const pattern = /\$\{([A-Z_][A-Z0-9_]*)\}/g;
    const matches = text.matchAll(pattern);
    return Array.from(new Set(Array.from(matches, (m) => m[1])));
  }

  sanitizeText(text: string, resolvedKeys: Record<string, string>): string {
    let sanitized = text;

    for (const [keyName, value] of Object.entries(resolvedKeys)) {
      if (value && value.length > 10) {
        const valueRegex = new RegExp(
          value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
          "g",
        );
        sanitized = sanitized.replace(valueRegex, `***${keyName}_REDACTED***`);
      }
    }

    sanitized = sanitized.replace(
      /\b(sk-[A-Za-z0-9]{20,})\b/g,
      "***API_KEY_REDACTED***",
    );
    sanitized = sanitized.replace(
      /\b(Bearer\s+[A-Za-z0-9_-]{20,})\b/g,
      "***BEARER_TOKEN_REDACTED***",
    );

    return sanitized;
  }
}
