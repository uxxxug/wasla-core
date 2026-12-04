/**
 * The trust routes.
 *
 * One command endpoint rather than twelve verbs. The commands are one closed
 * vocabulary that a client sends as `{command, ...}`, and splitting them into a
 * dozen paths would have meant a dozen places to keep the same validation in
 * step. The command name is parsed by the domain, and an unknown one is a
 * `400`, exactly like a known one with a field missing.
 *
 * Reads are `identity.read` and writes are `identity.write`: the graph is about
 * an identity and lives beside it. A separate `trust.write` permission would
 * have to be granted to every principal that already has `identity.write`, and
 * a permission nobody can hold without another one is a rename, not a boundary.
 */

import { invalid } from "../../platform/errors.js";
import { AUTHENTICATED } from "../../platform/http/authentication.js";
import { opaqueBody } from "../../platform/http/body.js";
import { keyed } from "../../platform/http/retry.js";
import type { Router } from "../../platform/http/router.js";
import { requirePrincipal } from "../identity-access/http.js";
import type { AuthenticatedPrincipal, IdentityService } from "../identity-access/service.js";
import { parseTrustCommand } from "./domain.js";
import type { TrustService } from "./service.js";

export function registerTrustRoutes(
  router: Router<AuthenticatedPrincipal>,
  trust: TrustService,
  identity: IdentityService,
): void {
  router.post(
    "/v1/trust/commands",
    // The body is validated by `parseTrustCommand`, not by `objectBody`: each
    // command admits a different set of keys, and a field list here that
    // declared the union of them would accept
    // `{command: "circle.create", wasla_code: ...}`.
    opaqueBody(
      "the command name decides which keys are legal, and `parseTrustCommand` is where that closed vocabulary lives; a field list here would be a second, weaker copy of it that accepts every key every command has",
    ),
    AUTHENTICATED,
    keyed(
      "the command endpoint creates circles, which a second call would duplicate. The caller's Idempotency-Key is what turns a retry into the answer CORE already gave; the endpoint itself cannot collapse a repeat, because `circle.create` twice is two circles by design",
    ),
    async (ctx) => {
      const actor = await requirePrincipal(ctx, identity, "identity.write");
      const command = parseTrustCommand(ctx.input.raw());
      // A person the caller names but cannot see is `{found:false}`, not 404:
      // the answer is the same shape whether or not the target is visible, so a
      // status cannot be used to ask whether a code exists. A malformed code is
      // answered the same way, for the same reason.
      if (command === "NOT_FOUND") return { status: 200, body: { found: false } };
      // A shape no command declares: the caller sent keys the command does not
      // have, or a value outside its list. This is the caller's mistake, not a
      // missing resource.
      if (command === null) throw invalid("unrecognised trust command");
      return {
        status: 200,
        body: await trust.run(
          { principal_id: actor.principal_id, identity_id: actor.identity_id },
          command,
        ),
      };
    },
  );

  // A person's card. The code is in the path because it is the thing a person
  // shares; the answer is the same shape whether or not the viewer may see them.
  router.get(
    "/v1/trust/people/:wasla_code",
    // Path parameters are read from the matched route, not declared as accepted
    // query parameters: declaring one here would make the router expect it in
    // the query string as well (the same convention every other module uses).
    [],
    AUTHENTICATED,
    async (ctx) => {
      const actor = await requirePrincipal(ctx, identity, "identity.read");
      return {
        status: 200,
        body: await trust.person(actor.identity_id, ctx.params["wasla_code"] ?? ""),
      };
    },
  );

  // The viewer's own graph: saved contacts, circles, invitations waiting on
  // them, and how much of each limit is spent.
  router.get("/v1/trust/overview", [], AUTHENTICATED, async (ctx) => {
    const actor = await requirePrincipal(ctx, identity, "identity.read");
    return { status: 200, body: await trust.overview(actor.identity_id) };
  });

  router.get(
    "/v1/trust/circles/:circle_id",
    [],
    AUTHENTICATED,
    async (ctx) => {
      const actor = await requirePrincipal(ctx, identity, "identity.read");
      const circle = await trust.circle(actor.identity_id, ctx.params["circle_id"] ?? "");
      // A circle the viewer may not see is absent, not forbidden, and answers in
      // the same shape as one that does not exist. A status would be a second
      // channel, and `403` would confirm the circle is there.
      return { status: 200, body: circle };
    },
  );
}
