import { AdminService, type AdminServiceOptions } from "../../../src/server/application/admin.ts";
import type { MasterKeyRotation } from "../../../src/server/ports/master-key-rotation.ts";
import type { Harness } from "./harness.ts";

export interface AdminStack {
  admin: AdminService;
  rotations: number;
}

/** The AdminService over a harness, with a counting rotation unless one is given. */
export function createAdmin(h: Harness, options: Partial<Pick<AdminServiceOptions, "rotation" | "platformLogins">> = {}): AdminStack {
  const stack: AdminStack = { admin: undefined as unknown as AdminService, rotations: 0 };
  const rotation: MasterKeyRotation = options.rotation ?? {
    rotate: async () => {
      stack.rotations += 1;
    },
  };
  stack.admin = new AdminService({
    repository: h.repository,
    rotation,
    ...(options.platformLogins === undefined ? {} : { platformLogins: options.platformLogins }),
  });
  return stack;
}
