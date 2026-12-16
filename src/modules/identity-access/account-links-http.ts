import { AUTHENTICATED } from "../../platform/http/authentication.js";
import { objectBody } from "../../platform/http/body.js";
import { natural } from "../../platform/http/retry.js";
import type { Router } from "../../platform/http/router.js";
import { ACCOUNT_LINK_BASES } from "./domain.js";
import { accountLinkView, type AccountLinkService } from "./account-links.js";
import { currentPrincipal } from "./http.js";
import type { AuthenticatedPrincipal } from "./service.js";

/**
 * The account-link API (ADR 0027). Every route needs a product's own service
 * credential; the product is that credential's `service_name`, never a field.
 */
export function registerAccountLinkRoutes(
  router: Router<AuthenticatedPrincipal>,
  links: AccountLinkService,
): void {
  router.post(
    "/v1/account-links",
    objectBody(
      { name: "account_id", kind: "text", required: true },
      { name: "channel_type", kind: "enum", values: ACCOUNT_LINK_BASES, required: true },
      { name: "external_id", kind: "text", required: true },
      { name: "verified_at", kind: "text", required: true },
    ),
    AUTHENTICATED,
    natural(
      "linkAccount resolves the active link by its (system, account_id) key: a repeat with the same verified channel finds the link it made and answers 200 with the same account_link_id and created=false, writing nothing; a repeat that disagrees is a 409, never a second row",
    ),
    async (ctx) => {
      const result = await links.linkAccount(currentPrincipal(ctx), {
        account_id: ctx.input.requiredText("account_id"),
        channel_type: ctx.input.requiredText("channel_type"),
        external_id: ctx.input.requiredText("external_id"),
        verified_at: ctx.input.requiredText("verified_at"),
        correlation_id: ctx.correlation_id,
      });
      return {
        status: result.created ? 201 : 200,
        body: {
          ...accountLinkView(result.link),
          created: result.created,
          identity_created: result.identity_created,
        },
      };
    },
  );

  router.get("/v1/account-links/:account_id", [], AUTHENTICATED, async (ctx) => {
    const link = await links.getAccountLink(currentPrincipal(ctx), ctx.params["account_id"]!);
    return { status: 200, body: accountLinkView(link) };
  });

  router.post(
    "/v1/account-links/unlink",
    objectBody(
      { name: "account_id", kind: "text", required: true },
      { name: "reason", kind: "text", required: true },
    ),
    AUTHENTICATED,
    natural(
      "unlinkAccount only ends an active link: a repeat finds no active link for the account and answers 404 without writing, so the link is ended once and audited once",
    ),
    async (ctx) => {
      const link = await links.unlinkAccount(
        currentPrincipal(ctx),
        ctx.input.requiredText("account_id"),
        ctx.input.requiredText("reason"),
        ctx.correlation_id,
      );
      return { status: 200, body: accountLinkView(link) };
    },
  );

  router.post(
    "/v1/account-links/erase",
    objectBody(
      { name: "account_id", kind: "text", required: true },
      { name: "reason", kind: "text", required: true },
    ),
    AUTHENTICATED,
    natural(
      "eraseAccountBasis only rewrites values that are still raw: a repeat finds every basis already erased and answers 200 with zero counts and no audit, so an erasure is applied once however often it is asked for",
    ),
    async (ctx) => {
      const result = await links.eraseAccountBasis(
        currentPrincipal(ctx),
        ctx.input.requiredText("account_id"),
        ctx.input.requiredText("reason"),
        ctx.correlation_id,
      );
      return { status: 200, body: result };
    },
  );

  router.post(
    "/v1/legacy-identities/erase",
    objectBody(
      { name: "legacy_id", kind: "text", required: true },
      { name: "reason", kind: "text", required: true },
    ),
    AUTHENTICATED,
    natural(
      "eraseLegacyIdentity replaces MOVE's key with a marker in the same transaction that settles the channels: a repeat no longer finds the key and answers 200 with legacy_released false and nothing written",
    ),
    async (ctx) => {
      const result = await links.eraseLegacyIdentity(
        currentPrincipal(ctx),
        ctx.input.requiredText("legacy_id"),
        ctx.input.requiredText("reason"),
        ctx.correlation_id,
      );
      return { status: 200, body: result };
    },
  );
}
