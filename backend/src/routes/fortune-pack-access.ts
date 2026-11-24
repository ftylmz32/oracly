/**
 * Tells the signed-in account whether a personal fortune may start.
 * A missing ledger or an unlisted catalog never becomes a free reading.
 */
import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import { loadFortunePackCatalog } from '../billing/fortune-pack-catalog.js';
import { createAuthenticationService } from '../auth/create-auth.js';
import { ErrorCode, errorEnvelope } from '../errors.js';
import { requireAuth } from '../middleware/auth.js';
import type { FirestoreReadingCreditLedger } from '../reading/reading-credit-ledger.js';
import type { FortuneSpendBudget } from '../reading/fortune-spend-budget.js';
import type { ReviewFortuneCredits } from '../review/review-fortune-credits.js';

export async function registerFortunePackAccessRoute(
  app: FastifyInstance,
  config: AppConfig,
  options: {
    ledger?: FirestoreReadingCreditLedger | null;
    spend?: FortuneSpendBudget;
    /** Store reviewers only: one review credit when they hold none. */
    reviewCredits?: ReviewFortuneCredits | null;
  } = {},
): Promise<void> {
  const authHook = requireAuth(createAuthenticationService(config));
  app.get(
    '/v1/billing/fortune-packs/access',
    { preHandler: [authHook] },
    async (request, reply) => {
      const identityKey = request.identityKey?.trim() ?? '';
      if (!identityKey) {
        return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
      }
      if (!config.paidReadingCreditsRequired) {
        return reply.code(200).send(closedBody('off', false, false));
      }
      const catalog = loadFortunePackCatalog(config.fortunePackIds, {
        listed: config.fortunePacksListed,
      });
      const listed = catalog.activatable && catalog.reason === 'ready';
      const ledger = options.ledger ?? null;
      if (!ledger || !identityKey) {
        return reply.code(200).send(closedBody('blocked', true, false));
      }
      await options.reviewCredits?.ensureCredit(identityKey);
      const summary = await ledger.accountSummary(identityKey);
      const heldOperations = await ledger.listHeldOperations(identityKey);
      // Missing spend budget is not a closed budget — only an enforced
      // spend gate may refuse new paid calls.
      const budgetOpen = options.spend?.enforced
        ? await options.spend.acceptsNewCall()
        : true;
      if (!budgetOpen) {
        return reply.code(200).send({
          status: 'blocked',
          creditsRequired: true,
          listed: false,
          budget: 'closed',
          ...summary,
          heldOperations,
        });
      }
      return reply.code(200).send({
        status: listed ? 'ready' : 'blocked',
        creditsRequired: true,
        listed,
        budget: 'open',
        ...summary,
        heldOperations,
      });
    },
  );
}

function closedBody(status: 'off' | 'blocked', creditsRequired: boolean, listed: boolean) {
  return { status, creditsRequired, listed, available: 0, reserved: 0, held: 0 };
}
