/**
 * The trust module's narrow view of a person, read from the identity module.
 *
 * The graph needs three things about an identity — its id, its public handle and
 * its display name — and nothing else. Asking `IdentityRepository` for them
 * directly would let any later edit reach for a phone number or a role, so the
 * narrow port is stated here and the adapter is the only place that knows which
 * identity calls answer it.
 *
 * Three absences are deliberate and identical: an identity whose status is not
 * `active` (erased, or merged into a survivor), an identity with no public
 * handle, and an identity that is not a person at all. A handle that names an
 * erased person must stop working; a person with no handle cannot be named on a
 * card; and a service identity — one whose principal carries a `service_name` —
 * is a system acting on CORE, not somebody another person can save, invite,
 * endorse or block. Naming it on a card would offer all four.
 *
 * What CORE does not have, and this module therefore does not invent: a staff
 * or employee flag. `platform_admin` and `support_agent` are roles inside an
 * organization, not a property of an identity, and an administrator is still a
 * person whose card is governed by the same rules as everyone else's. Hiding
 * "staff" would require a field in the identity contract; a local list of roles
 * here would be a second source of truth for who exists, and it would drift.
 * That distinction is written down in `docs/trust-network.md`.
 */

import type { IdentityRepository } from "../identity-access/ports.js";
import type { TrustDirectory } from "./repository.js";
import type { TrustIdentity } from "./domain.js";

export class IdentityTrustDirectory implements TrustDirectory {
  constructor(private readonly identities: IdentityRepository) {}

  async findIdentityByCode(wasla_code: string): Promise<TrustIdentity | undefined> {
    const handle = await this.identities.findPublicHandleByCode(wasla_code);
    return handle ? this.brief(handle.identity_id) : undefined;
  }

  async getIdentityBrief(identity_id: string): Promise<TrustIdentity | undefined> {
    return this.brief(identity_id);
  }

  private async brief(identity_id: string): Promise<TrustIdentity | undefined> {
    const identity = await this.identities.getIdentity(identity_id);
    if (!identity || identity.status !== "active") return undefined;
    const principal = await this.identities.findPrincipalByIdentity(identity_id);
    if (principal?.service_name) return undefined;
    const handle = await this.identities.getPublicHandle(identity_id);
    if (!handle) return undefined;
    return {
      identity_id: identity.identity_id,
      wasla_code: handle.wasla_code,
      display_name: identity.display_name,
    };
  }
}
