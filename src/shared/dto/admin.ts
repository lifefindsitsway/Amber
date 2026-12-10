import { z } from "zod";

/** `GET/PUT /api/admin/network-allowlist`: exact origins, normalized. */
export const networkAllowlistDtoSchema = z.object({ origins: z.array(z.string().min(1)) });
export type NetworkAllowlistDto = z.infer<typeof networkAllowlistDtoSchema>;

/** `POST /api/admin/credentials/reset`: the audit time written by the reset. */
export const credentialsResetDtoSchema = z.object({ credentialsResetAt: z.number().int().nonnegative() });
export type CredentialsResetDto = z.infer<typeof credentialsResetDtoSchema>;
